import { appendFileSync, existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { DOCTOR_WARN, EXIT_CODES, RunRequest, shellQuote, t, useColor } from "@snpa/common";
import { cleanRun, RunActiveError } from "./clean.js";
import { containerFlow } from "./container-flow.js";
import { diagnose, type Check } from "./doctor.js";
import { RunFailure } from "./flow.js";
import { prepareRun, type Prepared, type SpecRunOptions } from "./prepare.js";
import { createRedactor, type Redact } from "./redact.js";
import { followRun } from "./follow.js";
import { executeRun, type RunOptions } from "./run.js";
import { describeStackErrors, formatStack, listStacks, loadStack, originLabel } from "./stack.js";
import { createEventFormatter, formatReport, loadReport, nextSteps } from "./status.js";
import { checkDirs, listRuns } from "./status-list.js";

export const USAGE = t(`usage:
  snpa run --spec <path> --stack <name>
                                      指示書を実装し、Draft PR を作る。もう一度実行すると、続きから動く
  snpa run --issue <番号> --stack <name>
                                      issue の本文を指示書にして実装する。対象リポジトリの clone の中で実行する
  snpa run --request <request.json>   オーケストレーターからの依頼を実行する
  snpa status <dir>                   run の状態を表示する（outputDir か、その親を指定する）
  snpa status --follow <dir>          run の出来事を流し続ける（Ctrl+C で終わる。run には影響しない）
  snpa status [--follow] <dir>...     runsRoot の下の run を一覧にする。--follow は書き換え続ける（端末だけ）
  snpa stacks list                    スタック定義の一覧を表示する
  snpa stacks validate [name]         スタック定義を検証する（省略時はすべて）
  snpa stacks show <name>             継承後のスタック定義を、項目ごとの出所を付けて表示する
  snpa clean --output-dir <dir>       run のコンテナと専用 volume を消す（共通キャッシュは残す）
  snpa doctor [--stack <name>]        Docker や、Claude と GitHub の認証などの前提を点検する

options:
  --stacks-dir <dir>   利用者のスタック定義の置き場（既定: ~/.snpa/stacks）。同梱のスタックは常に使え、同名なら利用者のものを使う

run --spec と run --issue の options:
  --max-loops <N>         実装とレビューを繰り返す上限（1〜50。既定: 5）
  --base <branch>         起点と、PR の宛先（既定: origin の既定のブランチ）
  --name <name>           run の名前。同じ指示書や issue で、最初からやり直すときに使う
  --github <owner/repo>   PR を作るリポジトリ（既定: origin の URL から読む。github.com だけ）
  --github-api <url>      GitHub Enterprise Server の API の URL
  --runs-root <dir>       clone と結果の置き場所（既定: ~/.snpa/runs）`, `usage:
  snpa run --spec <path> --stack <name>
                                      implement the spec and create a draft PR. Run it again to resume
  snpa run --issue <number> --stack <name>
                                      implement using the issue body as the spec. Run it inside a clone of the target repository
  snpa run --request <request.json>   execute a request from the orchestrator
  snpa status <dir>                   show the state of a run (outputDir or its parent)
  snpa status --follow <dir>          keep printing the events of a run (Ctrl+C to quit; the run is not affected)
  snpa status [--follow] <dir>...     list the runs under runsRoot. --follow keeps redrawing (terminal only)
  snpa stacks list                    list the stack definitions
  snpa stacks validate [name]         validate stack definitions (all if omitted)
  snpa stacks show <name>             show a stack definition after inheritance, with the origin of each item
  snpa clean --output-dir <dir>       remove the containers and dedicated volumes of a run (the shared cache is kept)
  snpa doctor [--stack <name>]        check prerequisites such as Docker and Claude and GitHub credentials

options:
  --stacks-dir <dir>   where your stack definitions are (default: ~/.snpa/stacks). Bundled stacks are always available; yours win on the same name

options of run --spec and run --issue:
  --max-loops <N>         upper limit of implementation and review loops (1 to 50; default: 5)
  --base <branch>         base branch, also the PR target (default: the default branch of origin)
  --name <name>           run name. Use it to start over with the same spec or issue
  --github <owner/repo>   repository to create the PR in (default: read from the origin URL; github.com only)
  --github-api <url>      API URL of GitHub Enterprise Server
  --runs-root <dir>       where clones and results are kept (default: ~/.snpa/runs)`);

export { createRedactor, listStacks };
export { findOverlaps, listRuns, type RunsRoot } from "./status-list.js";

/** main が受け付けるコマンド */
export const COMMANDS = ["run", "status", "stacks", "clean", "doctor"];

const DEFAULT_MAX_LOOPS = 5;
const text = { type: "string" } as const;
const OPTIONS = {
  request: text, "stacks-dir": text, "output-dir": text, stack: text, spec: text, issue: text, "max-loops": text, base: text, name: text,
  github: text, "github-api": text, "runs-root": text, help: { type: "boolean", short: "h" }, follow: { type: "boolean" },
} as const;
type Values = ReturnType<typeof parseArgs<{ options: typeof OPTIONS }>>["values"];

/** CLI の本体。終了コードを返す。入力の誤りはやり直しても直らないので、再試行しない 30 にする。 */
export async function main(argv: string[], opts: Partial<RunOptions> = {}): Promise<number> {
  const redact = opts.redact ?? createRedactor();
  const fail = (message: string) => {
    console.error(redact(message));
    return EXIT_CODES.failed_fatal;
  };

  const print = (message: string) => console.log(redact(message));

  let values: Values;
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: OPTIONS }));
  } catch (e) {
    return fail(`${(e as Error).message}\n\n${USAGE}`);
  }
  if (values.help) {
    print(USAGE);
    return 0;
  }
  const [command, ...args] = positionals;
  /** 引数の数と、使えるオプションを確かめる。書き間違いを無視して動かさない */
  const accepts = (count: number, ...names: (keyof Values)[]) => args.length === count && Object.keys(values).every((k) => names.includes(k as keyof Values));
  const stacksDir = values["stacks-dir"];
  switch (command) {
    case "clean":
      // --stacks-dir は使わないが、受け取る。オーケストレーターは sandbox.cli に書かれた指定を、run にも clean にも付ける
      if (!accepts(0, "output-dir", "stacks-dir") || !values["output-dir"]) return fail(USAGE);
      return cleanCommand(values["output-dir"], print, fail);
    case "doctor":
      if (!accepts(0, "stack", "stacks-dir")) return fail(USAGE);
      return doctorCommand(await diagnose({ stacksDir, stack: values.stack }), print);
    case "status":
      if (!args.length || !accepts(args.length, "follow")) return fail(USAGE);
      if (args.length > 1 || isRunList(args[0]!)) return listCommand(args, values.follow ?? false, redact, fail);
      if (values.follow) return followCommand(args[0]!, redact, fail);
      return statusCommand(args[0]!, print, fail);
    case "stacks":
      if (!accepts(args.length, "stacks-dir")) return fail(USAGE);
      return stacksCommand(args, stacksDir, print, fail);
    case "run":
      if (values.request && accepts(0, "request", "stacks-dir")) return withSignals((signal) => runRequest(values.request!, stacksDir, { signal, ...opts, redact }, fail));
      if ((values.spec || values.issue) && values.stack && accepts(0, values.issue ? "issue" : "spec", "stack", "stacks-dir", "max-loops", "base", "name", "github", "github-api", "runs-root")) {
        const maxLoops = Number(values["max-loops"] ?? DEFAULT_MAX_LOOPS);
        if (!Number.isInteger(maxLoops) || maxLoops < 1 || maxLoops > 50) return fail(t(`--max-loops は 1〜50 の整数にしてください: ${values["max-loops"]}`, `--max-loops must be an integer from 1 to 50: ${values["max-loops"]}`));
        const { spec, issue, stack, base, name, github } = values;
        if (issue && !(/^[1-9]\d*$/.test(issue) && Number.isSafeInteger(Number(issue)))) return fail(t(`--issue には、issue の番号を指定してください（例: --issue 12）: ${issue}`, `--issue takes an issue number (example: --issue 12): ${issue}`));
        const source = issue ? { issue: Number(issue) } : { spec: spec! };
        const runsRoot = values["runs-root"] ?? join(homedir(), ".snpa", "runs");
        return withSignals((signal) => runSpec({ source, stack: stack!, stacksDir, maxLoops, base, name, github, githubApi: values["github-api"], runsRoot, signal }, { ...opts, redact }, print, fail));
      }
      return fail(USAGE);
    default:
      return fail(USAGE);
  }
}

type RunOverrides = Partial<RunOptions> & { redact: Redact };

/** 実行中の run。終わったものは外す */
const running = new Set<AbortController>();
/** 2 回目以降は何も起きない */
const stop = () => running.forEach((ac) => ac.abort());
let hungUp = false;
/** 端末を閉じた。後始末の間の出力は書けないので、そのエラーで落ちないようにする（console が受け止めるのは、最初の 1 回だけ） */
const hangup = () => {
  if (!hungUp) for (const stream of [process.stdout, process.stderr]) stream.on("error", () => {});
  hungUp = true;
  stop();
};

/**
 * 終了の合図を受け取れるようにして実行する。後始末の途中や、終わってからプロセスが終わるまでの間に落ちないよう、
 * 受け取りは一度始めたらやめない。
 */
async function withSignals(body: (signal: AbortSignal) => Promise<number>): Promise<number> {
  // 端末を閉じた後に初めて触ると、Node が端末を開こうとして固まるので、先に開いておく
  void [process.stdout, process.stderr];
  for (const [sig, listener] of [["SIGTERM", stop], ["SIGINT", stop], ["SIGHUP", hangup]] as const) {
    if (!process.listeners(sig).includes(listener)) process.on(sig, listener);
  }
  const ac = new AbortController();
  running.add(ac);
  try {
    return await body(ac.signal);
  } finally {
    running.delete(ac);
  }
}

async function runRequest(requestPath: string, stacksDir: string | undefined, opts: RunOverrides, fail: (m: string) => number): Promise<number> {
  let req: RunRequest;
  try {
    const parsed = RunRequest.safeParse(JSON.parse(readFileSync(requestPath, "utf8")));
    if (!parsed.success) {
      const issues = parsed.error.issues.map((i) => `- ${i.path.join(".") || t("(全体)", "(root)")}: ${i.message}`);
      return fail(t(`request が不正です: ${requestPath}\n${issues.join("\n")}`, `Invalid request: ${requestPath}\n${issues.join("\n")}`));
    }
    req = parsed.data;
  } catch (e) {
    return fail(t(`request を読めません: ${requestPath}: ${(e as Error).message}`, `Cannot read the request: ${requestPath}: ${(e as Error).message}`));
  }
  return execute(req, { flow: containerFlow({ stacksDir, onLine: (line) => console.log(opts.redact(line)) }), ...opts });
}

async function execute(req: RunRequest, opts: RunOptions & { redact: Redact }): Promise<number> {
  try {
    return await executeRun(req, opts);
  } catch (e) {
    // status.json を書けないなど、契約どおりに報告できない失敗
    console.error(opts.redact(t(`実行に失敗しました: ${(e as Error).message}`, `Execution failed: ${(e as Error).message}`)));
    return EXIT_CODES.failed_retryable;
  }
}

/** 人が指示書や issue から直接動かす（docs/human-cli.md）。準備の後は、run --request と同じ処理を通る。 */
async function runSpec(o: SpecRunOptions, opts: RunOverrides, print: (m: string) => void, fail: (m: string) => number): Promise<number> {
  let prepared: Prepared;
  try {
    print(t("前提を確かめ、専用の clone を用意しています", "Checking prerequisites and preparing a dedicated clone"));
    prepared = await prepareRun({ ...o, warn: print });
  } catch (e) {
    if (o.signal.aborted) {
      fail(t("中断しました", "Cancelled"));
      return EXIT_CODES.cancelled;
    }
    fail(e instanceof RunFailure ? `${e.code}: ${e.message}` : t(`準備に失敗しました: ${(e as Error).message}`, `Preparation failed: ${(e as Error).message}`));
    return e instanceof RunFailure && !e.retryable ? EXIT_CODES.failed_fatal : EXIT_CODES.failed_retryable;
  }
  const { req, ident, specCommit } = prepared;
  const { git, github, specPath, outputDir, loopStart } = req;
  const start = req.mode === "new"
    ? t("新しく始めます", "Starting a new run")
    : loopStart > 0 ? t(`ループ ${loopStart} から続けます`, `Resuming from loop ${loopStart}`) : t("仕様分析から始めます", "Starting from spec analysis");
  print([
    `${req.runId}  ${start}`,
    t(`  リポジトリ ${github!.owner}/${github!.repo}`, `  Repository ${github!.owner}/${github!.repo}`),
    t(`  起点       ${git.baseBranch}（${git.baseSha.slice(0, 7)}。push していないコミットは含みません）`, `  Base       ${git.baseBranch} (${git.baseSha.slice(0, 7)}; unpushed commits are not included)`),
    t(`  ブランチ   ${git.branch}`, `  Branch     ${git.branch}`),
    t(`  出力先     ${outputDir}`, `  Output     ${outputDir}`),
    "",
  ].join("\n"));
  const log = join(outputDir, "cli.log");
  const flow = opts.flow ?? containerFlow({ stacksDir: o.stacksDir, ident, onLine: (line) => appendFileSync(log, `${opts.redact(line)}\n`) });
  const format = createEventFormatter(outputDir, { redact: opts.redact, color: useColor() });
  const code = await execute(req, {
    signal: o.signal,
    ...opts,
    flow: (ctx) => {
      if (specCommit) ctx.emit({ type: "spec_commit", sha: specCommit, files: [specPath] });
      return flow(ctx);
    },
    onEvent: (e) => {
      const line = format(e);
      if (line) console.log(line); // 秘密情報は、色を付ける前に伏せてある
    },
  });
  try {
    const report = loadReport(outputDir);
    print(`\n${formatReport(report)}\n\n${nextSteps(report.status, { specPath, outputDir, issueId: req.issue.id })}`);
  } catch (e) {
    fail(t(`結果を表示できません: ${(e as Error).message}`, `Cannot show the result: ${(e as Error).message}`));
  }
  return code;
}

const MARK = { ok: "OK  ", warn: t(DOCTOR_WARN.ja, DOCTOR_WARN.en), ng: "NG  " } as const;

function doctorCommand(checks: Check[], print: (m: string) => void): number {
  for (const c of checks) print(`${MARK[c.level]} ${c.name}: ${c.detail.replaceAll("\n", "\n     ")}`);
  const count = (level: Check["level"]) => checks.filter((c) => c.level === level).length;
  const result = count("ng")
    ? t(`NG が ${count("ng")} 件あります。直すまで run は動きません`, `NG items: ${count("ng")}. run will not work until they are fixed`)
    : t("run を動かす前提はそろっています", "All prerequisites for run are met");
  print(`\n${result}${count("warn") ? t(`（注意 ${count("warn")} 件）`, ` (warnings: ${count("warn")})`) : ""}`);
  return count("ng") ? EXIT_CODES.failed_fatal : 0;
}

/** 終了コードは、run の状態ではなく、読めたかどうかを表す */
function statusCommand(dir: string, print: (m: string) => void, fail: (m: string) => number): number {
  try {
    print(formatReport(loadReport(dir)));
    return 0;
  } catch (e) {
    return fail((e as Error).message);
  }
}

async function followCommand(dir: string, redact: Redact, fail: (m: string) => number): Promise<number> {
  try {
    return await followRun(dir, redact);
  } catch (e) {
    return fail((e as Error).message);
  }
}

/** 1 つだけ渡した場所を、一覧にするか。無い場所は、今までどおり 1 件の run として理由を示す */
function isRunList(dir: string): boolean {
  if ([dir, join(dir, "out")].some((d) => existsSync(join(d, "status.json")))) return false;
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

async function listCommand(dirs: string[], follow: boolean, redact: Redact, fail: (m: string) => number): Promise<number> {
  try {
    const reason = checkDirs(dirs);
    if (reason) return fail(reason);
    const roots = dirs.map((dir) => ({ name: dirs.length > 1 ? dir : "", dir }));
    return await listRuns(roots, { redact, follow, noteEmpty: true });
  } catch (e) {
    return fail((e as Error).message);
  }
}

async function cleanCommand(outputDir: string, print: (m: string) => void, fail: (m: string) => number): Promise<number> {
  if (!existsSync(outputDir)) return fail(t(`outputDir がありません: ${outputDir}`, `outputDir does not exist: ${outputDir}`));
  try {
    const removed = await cleanRun(outputDir);
    print(t(`volume を ${removed} 個消しました: ${outputDir}`, `Removed volumes: ${removed}: ${outputDir}`));
    const runDir = dirname(resolve(outputDir));
    // 人用の run だけ。オーケストレーターの run（state.json がある）は、オーケストレーターが保持期間の後に消す
    if (basename(resolve(outputDir)) === "out" && existsSync(join(runDir, "work")) && !existsSync(join(runDir, "state.json"))) {
      print(t(
        `run のファイルは残しています。push していないコミットなど、要るものが無ければ消してください: rm -rf ${shellQuote(runDir)}`,
        `The run files are kept. If you need nothing in them, such as unpushed commits, remove them: rm -rf ${shellQuote(runDir)}`,
      ));
    }
    return 0;
  } catch (e) {
    fail(e instanceof RunActiveError ? e.message : t(`片付けに失敗しました: ${(e as Error).message}`, `Clean up failed: ${(e as Error).message}`));
    return EXIT_CODES.failed_retryable;
  }
}

function stacksCommand(args: string[], stacksDir: string | undefined, print: (m: string) => void, fail: (m: string) => number): number {
  const [command, name] = args;
  if (command === "show" && args.length === 2) {
    const r = loadStack(stacksDir, name!);
    if (!r.ok) return fail(`NG ${name}\n${describeStackErrors(r)}`);
    print(formatStack(r));
    return 0;
  }
  const isList = command === "list" && args.length === 1;
  if (!isList && !(command === "validate" && args.length <= 2)) return fail(USAGE);

  let names: string[];
  try {
    names = name === undefined ? listStacks(stacksDir).map((s) => s.name) : [name];
  } catch (e) {
    return fail((e as Error).message);
  }

  let code = 0;
  for (const n of names) {
    const r = loadStack(stacksDir, n);
    const label = r.source ? `\t${originLabel(r.source)}` : "";
    if (isList) print(`${n}\t${r.ok ? r.stack.image : t("（不正。stacks validate で確認）", "(invalid; check with stacks validate)")}${label}`);
    else if (r.ok) print(`OK ${n}${label}`);
    else code = fail(`NG ${n}\n${describeStackErrors(r)}`);
  }
  return code;
}
