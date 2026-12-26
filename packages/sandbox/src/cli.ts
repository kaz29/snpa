import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { EXIT_CODES, RunRequest } from "@agent-sandbox/common";
import { unimplementedFlow } from "./flow.js";
import { createRedactor } from "./redact.js";
import { executeRun, type RunOptions } from "./run.js";

const USAGE = `usage:
  agent-sandbox run --request <request.json>   オーケストレーターからの依頼を実行する`;

/** CLI の本体。終了コードを返す。入力の誤りはやり直しても直らないので、再試行しない 30 にする。 */
export async function main(argv: string[], opts: Partial<RunOptions> = {}): Promise<number> {
  const redact = opts.redact ?? createRedactor();
  const fail = (message: string) => {
    console.error(redact(message));
    return EXIT_CODES.failed_fatal;
  };

  let requestPath: string;
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: { request: { type: "string" }, help: { type: "boolean", short: "h" } },
    });
    if (values.help) {
      console.log(USAGE);
      return 0;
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
  try {
    return await executeRun(req, { flow: unimplementedFlow, signal: ac.signal, ...opts, redact });
  } catch (e) {
    // status.json を書けないなど、契約どおりに報告できない失敗
    console.error(redact(`実行に失敗しました: ${(e as Error).message}`));
    return EXIT_CODES.failed_retryable;
  } finally {
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
  }
}
