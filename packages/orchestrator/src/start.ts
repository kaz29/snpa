import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { isTty, launchedByShim, shimNote, useColor, t } from "@snpa/common";
import { z } from "zod";
import { CommandProposer } from "./adapters/command-proposer.js";
import { GitHubTracker, type RateLimit } from "./adapters/github.js";
import { diagnose, formatChecks, type Check } from "./check.js";
import { DEFAULT_CONFIG, isDefaultConfigTracked, printable, repositoryRoot } from "./default-config.js";
import { Config } from "./orchestrator/config.js";
import { reportToHerdr, takeHerdrPane } from "./herdr.js";
import { createLogView } from "./log-view.js";
import { authEntries, droppedAliases, droppedAliasMessage, hookEnv, missingAuth, missingAuthMessage, projectEnv } from "./orchestrator/auth.js";
import { GitOps } from "./orchestrator/git.js";
import { Orchestrator } from "./orchestrator/orchestrator.js";
import type { Logger } from "./orchestrator/ports.js";
import { ProcessRunner } from "./orchestrator/runner.js";
import { RunsRootError, claimOwner, lockRunsRoot } from "./orchestrator/runs-root.js";
import { Slots } from "./orchestrator/slots.js";
import { defaultProjectsDir, loadProjects, type Project } from "./projects.js";
import { REMOVED_COPILOT, usesRemovedCopilot } from "./proposer/removed.js";
import { readYaml } from "./yaml.js";

/** `--all` の、同時に動かす run の合計の上限の既定 */
const DEFAULT_MAX_RUNS = 3;

const USAGE = t(`usage: snpa start [--check] [--json] [-f <path> | <config>]   (環境変数 GITHUB_TOKEN か、設定の auth.githubTokenEnv に指定した変数が必要)
       snpa start --all [--check] [--json] [--projects-dir <dir>] [--max-runs <n>]
  指定が無ければ、リポジトリの直下の ${DEFAULT_CONFIG} を読む（snpa init で作る）
  -f, --file <path>     読む設定
  --check               起動せずに、設定と GitHub などの前提を点検する。NG があれば 1 で終わる
  --json                端末でも、ログを 1 行の JSON で出す（端末でなければ、指定しなくても JSON）
  --all                 プロジェクトの置き場の <名前>/config.yaml を、まとめて動かす
  --projects-dir <dir>  プロジェクトの置き場（既定は ~/.snpa/projects）
  --max-runs <n>        --all で、同時に動かす run の合計の上限（既定は ${DEFAULT_MAX_RUNS}）`, `usage: snpa start [--check] [--json] [-f <path> | <config>]   (requires the environment variable GITHUB_TOKEN, or the variable specified in auth.githubTokenEnv of the config)
       snpa start --all [--check] [--json] [--projects-dir <dir>] [--max-runs <n>]
  If not specified, reads ${DEFAULT_CONFIG} at the repository root (create it with snpa init)
  -f, --file <path>     Config to read
  --check               Check the config and prerequisites such as GitHub without starting. Exits with 1 if there is any NG
  --json                Print logs as one-line JSON even on a terminal (JSON without this option when not a terminal)
  --all                 Run <name>/config.yaml in the projects directory together
  --projects-dir <dir>  Projects directory (default: ~/.snpa/projects)
  --max-runs <n>        With --all, limit on the total number of runs at the same time (default: ${DEFAULT_MAX_RUNS})`);

function readArgs(args: string[]) {
  try {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        check: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        file: { type: "string", short: "f" },
        all: { type: "boolean", default: false },
        "projects-dir": { type: "string" },
        "max-runs": { type: "string" },
      },
    });
    const paths = [...(values.file === undefined ? [] : [values.file]), ...positionals];
    const { check, json, all, "projects-dir": projectsDir, "max-runs": maxRuns } = values;
    if (json && check) console.error(t("--json と --check は、一緒に使えません", "--json cannot be used with --check"));
    else if (all) {
      if (paths.length) console.error(t("--all は、-f や設定の指定と一緒に使えません", "--all cannot be used with -f or a config argument"));
      else if (maxRuns !== undefined && !/^[1-9]\d*$/.test(maxRuns)) console.error(t("--max-runs には、1 以上の整数を指定してください", "Specify an integer of 1 or more for --max-runs"));
      else return { check, json, all, projectsDir: projectsDir ?? defaultProjectsDir(), maxRuns: Number(maxRuns ?? DEFAULT_MAX_RUNS) };
    } else if (projectsDir !== undefined || maxRuns !== undefined) {
      console.error(t("--projects-dir と --max-runs は、--all と一緒に指定してください", "--projects-dir and --max-runs must be used with --all"));
    } else if (paths.length <= 1) return { check, json, all, configPath: paths[0] };
  } catch (e) {
    console.error((e as Error).message);
  }
  console.error(USAGE);
  process.exit(2);
}

function stopReading(message: string): never {
  console.error(message);
  process.exit(2);
}

/** 指定が無いときに読む設定。Git に追跡されていれば、読まずに止める */
function defaultConfigPath(): string {
  let root: string;
  try {
    root = repositoryRoot(process.cwd());
  } catch (e) {
    stopReading(t(`既定の設定（${DEFAULT_CONFIG}）を探せません。対象リポジトリの中で snpa init を実行して作るか、-f で設定を指定してください: ${(e as Error).message}`, `Cannot look for the default config (${DEFAULT_CONFIG}). Create it by running snpa init inside the target repository, or specify a config with -f: ${(e as Error).message}`));
  }
  const path = join(root, DEFAULT_CONFIG);
  if (!existsSync(path)) stopReading(t(`設定がありません: ${path}\nsnpa init で作るか、-f で設定を指定してください`, `There is no config: ${path}\nCreate it with snpa init, or specify a config with -f`));
  let tracked: boolean;
  try {
    tracked = isDefaultConfigTracked(root);
  } catch (e) {
    stopReading(t(`設定が Git に追跡されているかを確かめられないので、読みません: ${path}: ${(e as Error).message}`, `Not reading the config, because it cannot be confirmed whether it is tracked by Git: ${path}: ${(e as Error).message}`));
  }
  if (tracked) {
    stopReading(
      t(`設定が Git に追跡されているので、読みません: ${path}\n設定のコマンドは、このマシンで実行されます。中身を確かめたうえで、git rm --cached で追跡から外すか、-f で場所を指定してください`, `Not reading the config, because it is tracked by Git: ${path}\nThe commands in the config are executed on this machine. After checking its contents, remove it from tracking with git rm --cached, or specify the location with -f`),
    );
  }
  return path;
}

/** 設定は YAML として読む。JSON も読める */
function readConfig(path: string): unknown {
  try {
    return readYaml(path);
  } catch (e) {
    stopReading(t(`設定を読めません: ${path}: ${printable((e as Error).message.trim())}`, `Cannot read the config: ${path}: ${printable((e as Error).message.trim())}`));
  }
}

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * 設定に書くコマンドの先頭の "snpa" を、動いている snpa 自身（node の実体と入口の絶対パス）に置き換える。sandbox.cli は省略できる。
 * PATH を通さないので、Volta などの shim を挟まず、終了の合図が直接届く。形の誤りは、後の検証に任せる。
 */
export function withSelf(raw: unknown, self: string[]): unknown {
  if (!isMap(raw)) return raw;
  const replace = (command: unknown) => (Array.isArray(command) && command[0] === "snpa" ? [...self, ...command.slice(1)] : command);
  const { sandbox = {}, proposer } = raw;
  return {
    ...raw,
    sandbox: isMap(sandbox) ? { ...sandbox, cli: replace(sandbox.cli ?? ["snpa"]) } : sandbox,
    ...(isMap(proposer) ? { proposer: { ...proposer, command: replace(proposer.command) } } : {}),
  };
}

type Herdr = ReturnType<typeof takeHerdrPane>;

/** 常駐する本体。終了の合図で止まったら、終了コードを返す。呼び出し元はすぐにプロセスを終えること。self は、この snpa を起動するコマンド（snpa コマンドから呼ばれたときだけ） */
export async function start(argv: string[], { self }: { self?: string[] } = {}): Promise<number> {
  const args = readArgs(argv);
  // 点検を含め、この後に起動する子プロセスに HERDR_ を渡さないよう、最初に取り除く
  const herdr = takeHerdrPane(process.env);
  const transform = (raw: unknown) => (self ? withSelf(raw, self) : raw);
  // 代わりのコマンドを示せるのは、snpa コマンドから呼ばれたときだけ
  const note = self && launchedByShim() ? shimNote(self[1]!) : undefined;
  const shim: Check[] = note ? [{ level: "warn", name: t("起動のしかた", "How it was started"), detail: note }] : [];

  if (args.all) {
    const { projects, errors } = loadProjects(args.projectsDir, { transform, requireProposer: !args.check, authEnv: args.check ? undefined : process.env });
    // 共通のトークンは、専用のトークンを指定していないプロジェクトがあるときだけ要る
    if (!args.check && !process.env.GITHUB_TOKEN && projects.some((p) => p.config.auth?.githubTokenEnv === undefined)) {
      errors.push(t("GITHUB_TOKEN が未設定です", "GITHUB_TOKEN is not set"));
    }
    if (errors.length) {
      console.error(errors.join("\n\n"));
      return 2;
    }
    const targets = withEnv(projects);
    if (args.check) return checkAll(targets, shim);
    return run(targets, { note, herdr, json: args.json, slots: new Slots(args.maxRuns) });
  }

  const configPath = args.configPath ?? defaultConfigPath();
  const parsed = Config.safeParse(transform(readConfig(configPath)));
  if (!parsed.success) {
    console.error(t(`設定が不正です: ${configPath}\n${z.prettifyError(parsed.error)}`, `Invalid config: ${configPath}\n${z.prettifyError(parsed.error)}`));
    return 2;
  }
  const config = parsed.data;
  const [target] = withEnv([{ config }]);
  if (args.check) {
    const checks = [...shim, ...(await check(target!))];
    console.log(formatChecks(checks));
    return checks.some((c) => c.level === "ng") ? 1 : 0;
  }
  const missing = missingAuth(config.auth, process.env);
  if (missing.length) {
    console.error(missing.map((e) => `${missingAuthMessage(e)}: ${configPath}`).join("\n"));
    return 2;
  }
  if (!target!.env.GITHUB_TOKEN) {
    console.error(t("GITHUB_TOKEN が未設定です", "GITHUB_TOKEN is not set"));
    return 2;
  }
  if (!config.proposer) {
    console.error(t("config.proposer が未設定です（ブロッカー解消案を作るコマンド）", "config.proposer is not set (the command that drafts answers to questions)"));
    return 2;
  }
  if (usesRemovedCopilot(config.proposer.command)) {
    console.error(`${REMOVED_COPILOT}: ${configPath}`);
    return 2;
  }
  return run([target!], { note, herdr, json: args.json });
}

/** 一緒に動かすプロジェクトのそれぞれに、子プロセスに渡す環境変数を付ける */
function withEnv<T extends { config: Config }>(projects: T[]): (T & Pick<Target, "env" | "hookEnv" | "dropped">)[] {
  const names = projects.flatMap((p) => authEntries(p.config.auth).map((e) => e.variable));
  const forHooks = hookEnv(names);
  return projects.map((p) => ({ ...p, env: projectEnv(p.config.auth, names), hookEnv: forHooks, dropped: droppedAliases(p.config.auth, names) }));
}

const check = ({ config, env, hookEnv, dropped }: Target) => diagnose({ config, env, hookEnv, dropped, token: env.GITHUB_TOKEN, missing: missingAuth(config.auth, process.env) });

/** プロジェクトごとに、見出しを付けて順に点検する。NG が 1 件でもあれば 1 */
async function checkAll(projects: (Project & Target)[], shim: Check[]): Promise<number> {
  if (shim.length) console.log(`${formatChecks(shim)}\n`);
  let code = 0;
  for (const project of projects) {
    const { name, config } = project;
    const checks = await check(project);
    console.log(t(`== ${printable(name)}（${printable(`${config.repo.owner}/${config.repo.name}`)}）\n${formatChecks(checks)}\n`, `== ${printable(name)} (${printable(`${config.repo.owner}/${config.repo.name}`)})\n${formatChecks(checks)}\n`));
    if (checks.some((c) => c.level === "ng")) code = 1;
  }
  return code;
}

/** 動かす 1 件。name は `--all` のときだけ */
interface Target {
  name?: string;
  config: Config;
  /** このプロジェクトの子プロセスに渡す環境変数。GitHub のトークンは GITHUB_TOKEN */
  env: NodeJS.ProcessEnv;
  /** 完了の hook に渡す環境変数 */
  hookEnv: NodeJS.ProcessEnv;
  /** 使わない認証情報と同じ値なので、env から除いた変数の名前 */
  dropped: string[];
}

interface RunOptions {
  note?: string;
  herdr: Herdr;
  /** 端末でも JSON で出す */
  json: boolean;
  /** `--all` の全体の枠 */
  slots?: Slots;
}

/** 全部の runsRoot を占有してから常駐する。1 つでも失敗したら、どれも起動せず、取得済みの占有を手放す */
async function run(targets: Target[], opts: RunOptions): Promise<number> {
  const about = (name: string | undefined, message: string) => (name === undefined ? message : `${printable(name)}: ${message}`);
  const releases: (() => void)[] = [];
  let current: Target | undefined;
  try {
    // 別の snpa start や別のリポジトリの run に触らないよう、recover より前に確かめる
    for (current of targets) {
      releases.push(lockRunsRoot(current.config.runsRoot));
      claimOwner(current.config);
    }
    return await serve(targets, opts);
  } catch (e) {
    if (!(e instanceof RunsRootError)) throw e;
    console.error(about(current?.name, e.message));
    return 1;
  } finally {
    for (const release of releases) release();
  }
}

/** 常駐して、issue を処理する。全部の runsRoot を占有している間に呼ぶ */
async function serve(targets: Target[], { note, herdr, json, slots }: RunOptions): Promise<number> {
  const view = json || !isTty() ? undefined : createLogView({ color: useColor() });
  const logger = (target?: Pick<Target, "name" | "config">): Logger => (level, message, meta) => {
    const project = target?.name;
    if (!view) return console.log(JSON.stringify({ ts: new Date().toISOString(), level, message, project, ...meta }));
    const config = target?.config;
    const text = view({ level, message, meta, project, runsRoot: config?.runsRoot, readyLabel: config?.labels.ready }, new Date());
    if (text !== null) console.log(text);
  };
  const log = logger();
  if (note) log("warn", note);

  /** rate limit の待ちは、同じトークンのプロジェクトの間だけで共有する（apiBase は loadProjects が 1 つだと確かめる） */
  const rateLimits = new Map<string, RateLimit>();
  const rateLimitOf = (token: string) => {
    const limit = rateLimits.get(token) ?? { limitedUntil: 0 };
    rateLimits.set(token, limit);
    return limit;
  };

  let stopping = false;
  /** 権限の不足で止めたプロジェクトがある。終了コードは 1 */
  let failed = false;
  let finish = (_code: number) => {};
  const stopped = new Promise<number>((resolve) => (finish = resolve));

  const projects = targets.map(({ name, config, env, hookEnv, dropped }) => {
    // 常駐する前に、有無を確かめてある
    const token = env.GITHUB_TOKEN!;
    const projectLog = logger({ name, config });
    if (dropped.length) projectLog("warn", droppedAliasMessage(dropped, config.hooks?.review && hookEnv));
    const project = {
      name,
      config,
      log: projectLog,
      /** 権限の不足で、このプロジェクトだけを止めた */
      denied: false,
      ticking: Promise.resolve(),
      orchestrator: new Orchestrator({
        config,
        tracker: new GitHubTracker({
          owner: config.repo.owner, repo: config.repo.name, token, apiBase: config.repo.apiBase, rateLimit: rateLimitOf(token),
        }),
        // 常駐する前に、有無を確かめてある
        proposer: new CommandProposer({ command: config.proposer!.command, timeoutMs: config.proposer!.timeoutMs, env }),
        git: new GitOps(config.git, { env }),
        runner: new ProcessRunner({ ...config.sandbox, git: config.git, env }),
        log: projectLog,
        hookEnv,
        slots: slots?.queue(name!),
        onPermissionDenied: () => {
          project.denied = failed = true;
          if (projects.every((p) => p.denied)) void stop(1);
          else void project.orchestrator.shutdown();
        },
      }),
    };
    return project;
  });

  for (const p of projects) p.orchestrator.recover();

  // 止めたプロジェクトの run は動かないので、伝える状態に含めない
  const releaseHerdr = herdr
    ? reportToHerdr(herdr, () => projects.filter((p) => !p.denied).map((p) => ({ runsRoot: p.config.runsRoot, project: p.name })), log)
    : undefined;

  const loop = async (p: (typeof projects)[number]) => {
    const tick = async () => {
      try {
        await p.orchestrator.tick();
      } catch (e) {
        p.log("error", "tick failed", { error: (e as Error).message });
      }
    };
    while (!stopping && !p.denied) {
      await (p.ticking = tick());
      await new Promise((r) => setTimeout(r, p.config.pollIntervalMs));
    }
  };
  const stop = async (code: number) => {
    if (stopping) return; // sandbox の終了待ち。killGraceMs を過ぎれば SIGKILL されるので、必ず終わる
    stopping = true;
    // 処理中の tick は 3 秒だけ待つ（途中で終わっても、次の起動で続きから処理する）
    const ticking = Promise.all(projects.map((p) => p.ticking));
    await Promise.all([
      releaseHerdr?.(),
      ...projects.map((p) => p.orchestrator.shutdown()),
      Promise.race([ticking, new Promise((r) => setTimeout(r, 3_000))]),
    ]);
    finish(failed ? 1 : code);
  };
  // 端末を閉じた後に初めて触ると、Node が端末を開こうとして固まるので、先に開いておく
  const outputs = [process.stdout, process.stderr];
  let hungUp = false;
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(sig, () => {
      // 端末を閉じた。後始末の間のログは書けないので、そのエラーで落ちないようにする（console が受け止めるのは、最初の 1 回だけ）
      if (sig === "SIGHUP" && !hungUp) {
        hungUp = true;
        for (const stream of outputs) stream.on("error", () => {});
      }
      if (!stopping) log("info", `received ${sig}; stopping children`);
      void stop(0);
    });
  }
  for (const p of projects) {
    p.log("info", "started; waiting for issues", {
      repo: `${p.config.repo.owner}/${p.config.repo.name}`,
      label: p.config.labels.ready,
      runsRoot: p.config.runsRoot,
    });
  }
  for (const p of projects) void loop(p);
  return stopped;
}
