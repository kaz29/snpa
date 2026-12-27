#!/usr/local/bin/node
// 偽の Claude CLI。issue タイトルの [シナリオ] で答えを変える（docs/contract-test.md「シナリオの再現」）。
// 既定では、テストと実装のファイルを 1 つずつ書いて承認する。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const input = JSON.parse(readFileSync(0, "utf8"));
const { issue, loop, resolutions } = input;
const scenario = /\[(\w+)\]/.exec(issue.title)?.[1] ?? "ok";
const phase = "diff" in input ? "review" : "checks" in input ? "prod_impl" : "testCommand" in input ? "test_impl" : "spec_analysis";
const answered = resolutions.length > 0;

/** run で初めてなら true。HOME は run ごとの volume なので、再試行でも残る */
function firstTime() {
  const mark = join(process.env.HOME, "fake-claude-once");
  if (existsSync(mark)) return false;
  writeFileSync(mark, "");
  return true;
}
const hang = () => new Promise(() => setInterval(() => {}, 1_000));
function fail(status, result) {
  console.log(JSON.stringify({ is_error: true, result, api_error_status: status }));
  process.exit(1);
}

if (scenario === "stall" || scenario === "hang") await hang();
// この間に、テストが CLI を SIGKILL する。Claude が動き出す前に落ちると、再試行のほうが「初めて」になるので、待ち続けずに先へ進む
if ((scenario === "crash" || (scenario === "loop_crash" && loop === 3)) && firstTime()) await new Promise((r) => setTimeout(r, 10_000));
if (scenario === "flaky" && firstTime()) fail(529, "overloaded");
if (scenario === "fatal") fail(401, "invalid token");

const blockers = [];
if (!answered && ((scenario === "blocked" && phase === "spec_analysis") || (scenario === "loop_blocked" && loop === 3))) {
  blockers.push({ id: "b1", kind: "spec_ambiguity", question: "ページサイズの上限は?", evidence: "指示書に記載なし", impact: "境界値テストが書けない", options: [{ label: "100", description: "既存 API と同じ" }] });
}
const rejected = scenario === "loop" || (!answered && ["loop_blocked", "loop_crash"].includes(scenario) && loop < 3);

const write = (ext, text) => {
  mkdirSync("impl", { recursive: true });
  writeFileSync(`impl/${issue.id}.${ext}`, `${text}\n`);
};
const results = {
  spec_analysis: () => ({ blockers }),
  test_impl: () => (write("test", `test of loop ${loop}`), { summary: "テストを書いた", blockers }),
  prod_impl: () => (write("txt", `implemented issue ${issue.id} (loop ${loop})`), { summary: "実装した", blockers }),
  review: () => ({
    summary: rejected ? "指摘が解消しない" : "指摘事項なし",
    findings: rejected ? [{ severity: "must", file: `impl/${issue.id}.txt`, line: 1, problem: "指示書と違う", suggestion: "直す" }] : [],
    blockers,
  }),
};
console.log(JSON.stringify({ is_error: false, structured_output: results[phase]() }));
