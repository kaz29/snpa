import { existsSync, readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { EXIT_CODES, RunRequest } from "@agent-sandbox/common";
import { cleanRun, RunActiveError } from "./clean.js";
import { containerFlow } from "./container-flow.js";
import { diagnose, type Check } from "./doctor.js";
import { createRedactor } from "./redact.js";
import { executeRun, type RunOptions } from "./run.js";
import { DEFAULT_STACKS_DIR, listStacks, loadStack } from "./stack.js";
import { formatReport, loadReport } from "./status.js";

const USAGE = `usage:
  asbx run --request <request.json>   オーケストレーターからの依頼を実行する
  asbx status <dir>                   run の状態を表示する（outputDir か、その親を指定する）
  asbx stacks list                    スタック定義の一覧を表示する
  asbx stacks validate [name]         スタック定義を検証する（省略時はすべて）
  asbx clean --output-dir <dir>       run のコンテナと専用 volume を消す（共通キャッシュは残す）
  asbx doctor [--stack <name>]        Docker や、Claude と GitHub の認証などの前提を点検する

options:
  --stacks-dir <dir>   スタック定義の場所（既定: このリポジトリの stacks/）`;

/** CLI の本体。終了コードを返す。入力の誤りはやり直しても直らないので、再試行しない 30 にする。 */
export async function main(argv: string[], opts: Partial<RunOptions> = {}): Promise<number> {
  const redact = opts.redact ?? createRedactor();
  const fail = (message: string) => {
    console.error(redact(message));
    return EXIT_CODES.failed_fatal;
  };

  let requestPath: string;
  let stacksDir: string;
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: { request: { type: "string" }, "stacks-dir": { type: "string" }, "output-dir": { type: "string" }, stack: { type: "string" }, help: { type: "boolean", short: "h" } },
    });
    if (values.help) {
      console.log(USAGE);
      return 0;
    }
    stacksDir = values["stacks-dir"] ?? DEFAULT_STACKS_DIR;
    const outputDir = values["output-dir"];
    if (positionals[0] === "clean") {
      // --stacks-dir は使わないが、受け取る。オーケストレーターは sandbox.cli に書かれた指定を、run にも clean にも付ける
      if (positionals.length !== 1 || !outputDir || values.request !== undefined) return fail(USAGE);
      return await cleanCommand(outputDir, (m) => console.log(redact(m)), fail);
    }
    if (outputDir !== undefined) return fail(USAGE);
    if (positionals[0] === "doctor") {
      if (positionals.length !== 1 || values.request !== undefined) return fail(USAGE);
      return doctorCommand(await diagnose({ stacksDir, stack: values.stack }), (m) => console.log(redact(m)));
    }
    if (values.stack !== undefined) return fail(USAGE);
    if (positionals[0] === "status") {
      if (positionals.length !== 2 || values.request !== undefined || values["stacks-dir"] !== undefined) return fail(USAGE);
      return statusCommand(positionals[1]!, (m) => console.log(redact(m)), fail);
    }
    if (positionals[0] === "stacks" && values.request === undefined) {
      return stacksCommand(positionals.slice(1), stacksDir, (m) => console.log(redact(m)), fail);
    }
    if (positionals.length !== 1 || positionals[0] !== "run" || !values.request) return fail(USAGE);
    requestPath = values.request;
  } catch (e) {
    return fail(`${(e as Error).message}\n\n${USAGE}`);
  }

  let req: RunRequest;
  try {
    const parsed = RunRequest.safeParse(JSON.parse(readFileSync(requestPath, "utf8")));
    if (!parsed.success) {
      const issues = parsed.error.issues.map((i) => `- ${i.path.join(".") || "(全体)"}: ${i.message}`);
      return fail(`request が不正です: ${requestPath}\n${issues.join("\n")}`);
    }
    req = parsed.data;
  } catch (e) {
    return fail(`request を読めません: ${requestPath}: ${(e as Error).message}`);
  }

  const ac = new AbortController();
  const stop = () => ac.abort(); // 2 回目以降は何も起きない。後始末の途中で落とさないため、外さずに残す
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  const flow = containerFlow({ stacksDir, onLine: (line) => console.log(redact(line)) });
  try {
    return await executeRun(req, { flow, signal: ac.signal, ...opts, redact });
  } catch (e) {
    // status.json を書けないなど、契約どおりに報告できない失敗
    console.error(redact(`実行に失敗しました: ${(e as Error).message}`));
    return EXIT_CODES.failed_retryable;
  } finally {
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
  }
}

const MARK = { ok: "OK  ", warn: "注意", ng: "NG  " } as const;

function doctorCommand(checks: Check[], print: (m: string) => void): number {
  for (const c of checks) print(`${MARK[c.level]} ${c.name}: ${c.detail.replaceAll("\n", "\n     ")}`);
  const count = (level: Check["level"]) => checks.filter((c) => c.level === level).length;
  print(`\n${count("ng") ? `NG が ${count("ng")} 件あります。直すまで run は動きません` : "run を動かす前提はそろっています"}${count("warn") ? `（注意 ${count("warn")} 件）` : ""}`);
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

async function cleanCommand(outputDir: string, print: (m: string) => void, fail: (m: string) => number): Promise<number> {
  if (!existsSync(outputDir)) return fail(`outputDir がありません: ${outputDir}`);
  try {
    print(`volume を ${await cleanRun(outputDir)} 個消しました: ${outputDir}`);
    return 0;
  } catch (e) {
    fail(e instanceof RunActiveError ? e.message : `片付けに失敗しました: ${(e as Error).message}`);
    return EXIT_CODES.failed_retryable;
  }
}

function stacksCommand(args: string[], stacksDir: string, print: (m: string) => void, fail: (m: string) => number): number {
  const [command, name] = args;
  const isList = command === "list" && args.length === 1;
  if (!isList && !(command === "validate" && args.length <= 2)) return fail(USAGE);

  let names: string[];
  try {
    names = name === undefined ? listStacks(stacksDir) : [name];
  } catch (e) {
    return fail(`スタック定義の場所を読めません: ${stacksDir}: ${(e as Error).message}`);
  }
  if (names.length === 0) {
    const message = `スタック定義がありません: ${stacksDir}`;
    if (!isList) return fail(message); // 何も検証していないのに成功と見せない
    print(message);
    return 0;
  }

  let code = 0;
  for (const n of names) {
    const r = loadStack(stacksDir, n);
    if (isList) print(`${n}\t${r.ok ? r.stack.image : "（不正。stacks validate で確認）"}`);
    else if (r.ok) print(`OK ${n}`);
    else code = fail(`NG ${n}\n${r.errors.map((e) => `- ${e}`).join("\n")}`);
  }
  return code;
}
