import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { JsonlEventWriter, OrchestratorEvent, RunEvent, writeClosed, writeStop } from "@snpa/common";
import { collect, format } from "../src/report.js";
import { outDir, runDir, saveState } from "../src/orchestrator/state.js";

/** 案件の文章に入れる目印。集計のどこにも出てはいけない */
const SECRET = "案件の秘密";
type Event = { type: string } & Record<string, unknown>;

function runs() {
  const root = mkdtempSync(join(tmpdir(), "report-"));
  const run = (n: number, status: "running" | "retry_wait" | "waiting_human" | "done" | null, events: Event[], resumes = 0) => {
    const runId = `issue-${n}`;
    const dir = runDir(root, runId);
    mkdirSync(dir, { recursive: true });
    if (status) saveState(root, { runId, issueId: String(n), issueNumber: n, issueTitle: SECRET, branch: `ai/${SECRET}`, baseSha: "abcdef0", specPath: SECRET, stack: SECRET, status, round: 0, retries: 0, loopStart: 0, resolutions: [], needsClean: false });
    const sandbox = new JsonlEventWriter({ path: join(outDir(root, runId), "events.jsonl"), runId, schema: RunEvent });
    for (const e of events) sandbox.emit(e);
    const own = new JsonlEventWriter({ path: join(dir, "orchestrator-events.jsonl"), runId, schema: OrchestratorEvent });
    for (let i = 0; i < resumes; i++) own.emit({ type: "resumed", fromSha: "abcdef0" });
    return dir;
  };
  return { root, run };
}
const started: Event = { type: "run_started", stack: SECRET, maxLoops: 3 };
const phase = (name: string, loop: number, ms: number, ok = true, inside: Event[] = []): Event[] => [
  { type: "phase_started", phase: name, loop },
  ...inside,
  { type: "phase_finished", phase: name, loop, ok, durationMs: ms },
];
const tests = (loop: number, ok: boolean): Event => ({ type: "tests_ran", loop, ok });
const review = (loop: number, verdict: string): Event => ({ type: "review_result", loop, verdict, openFindings: verdict === "approve" ? 0 : 1, summary: SECRET });
const finished = (state: string, exitCode: number): Event => ({ type: "run_finished", state, exitCode });
const error = (code: string) => ({ code, message: SECRET, retryable: true });
const success = [started, tests(0, true), ...phase("spec_analysis", 0, 1000), ...phase("test_impl", 1, 2000, true, [tests(1, false)]), ...phase("prod_impl", 1, 3000, true, [tests(1, true)]), ...phase("review", 1, 500, true, [review(1, "approve")]), finished("succeeded", 0)];

describe("snpa report", () => {
  it("止まらずに成功した run の、起動、ループ、時間、テスト、レビューを数える", () => {
    const { root, run } = runs();
    run(1, "done", success);
    const { runs: [r], total } = collect(root);
    assert.equal(r!.result, "succeeded");
    assert.deepEqual([r!.launches, r!.resumes, r!.loops, r!.unreadable], [1, 0, 1, 0]);
    assert.deepEqual(r!.phases, { spec_analysis: { count: 1, notOk: 0, ms: 1000 }, test_impl: { count: 1, notOk: 0, ms: 2000 }, prod_impl: { count: 1, notOk: 0, ms: 3000 }, review: { count: 1, notOk: 0, ms: 500 } });
    // テストを書いた直後の失敗は正しい動きなので、実装した後の結果だけを数える
    assert.deepEqual(r!.testsAfterImpl, { ok: 1, failed: 0 });
    assert.deepEqual(r!.reviews, { approve: 1 });
    assert.deepEqual([total.runs, total.results.succeeded, total.unattended], [1, 1, 1]);
  });

  it("質問で止まり、回答で再開した run は、止まった種類、質問の種類、答えるまでの時間を数える", () => {
    const { root, run } = runs();
    const dir = run(2, "done", [started, ...phase("spec_analysis", 0, 1000), { type: "blocked", blockerIds: [SECRET.length.toString()] }, finished("blocked", 40), ...success], 1);
    writeStop(dir, { runId: "issue-2", createdAt: "2026-12-28T00:00:00Z", kind: "blocked", message: SECRET, allowedActions: ["resume", "abort"], blockers: [{ id: "b1", kind: "spec_ambiguity", question: SECRET }, { id: "b2", kind: "spec_ambiguity", question: SECRET }] });
    writeClosed(dir, { stopId: "001", closedAt: "2026-12-28T00:01:30Z", reason: "resumed", replyId: "001" });
    const { runs: [r], total } = collect(root);
    assert.deepEqual([r!.result, r!.launches, r!.resumes], ["succeeded", 2, 1]);
    assert.deepEqual([r!.stops, r!.blockers, r!.waitedMs], [{ blocked: 1 }, { spec_ambiguity: 2 }, 90_000]);
    assert.equal(total.unattended, 0, "人が答えたので、人の対応なしの成功には数えない");
  });

  it("失敗は code ごとに数え、sandbox と停止の両方に残る同じ失敗を二重に数えない", () => {
    const { root, run } = runs();
    const failed = [started, { type: "error", error: error("CLAUDE_TIMEOUT") }, finished("failed", 10)];
    const stop = (dir: string, n: number, code: string) => writeStop(dir, { runId: `issue-${n}`, createdAt: "2026-12-28T00:00:00Z", kind: "failed", message: SECRET, allowedActions: ["resume"], error: error(code) });
    stop(run(3, "waiting_human", [...failed, ...failed]), 3, "CLAUDE_TIMEOUT");
    stop(run(4, "waiting_human", []), 4, "LAUNCH_FAILED"); // sandbox が記録を残せなかった失敗
    stop(run(5, "waiting_human", []), 5, `${SECRET} code`); // 決まった形でない code は、文章かもしれない
    const { runs: rs, total } = collect(root);
    assert.deepEqual(rs.map((r) => [r.result, r.errors]), [["waiting", { CLAUDE_TIMEOUT: 2 }], ["waiting", { LAUNCH_FAILED: 1 }], ["waiting", { OTHER: 1 }]]);
    assert.deepEqual(total.errors, { CLAUDE_TIMEOUT: 2, LAUNCH_FAILED: 1, OTHER: 1 });
  });

  it("実行中、中止、着手前に止まった run を区別する。番号の順に並べる", () => {
    const { root, run } = runs();
    run(10, "running", [started]);
    run(9, "retry_wait", [started]);
    run(8, "done", [started, finished("cancelled", 130)]);
    writeStop(run(7, null, []), { runId: "issue-7", createdAt: "2026-12-28T00:00:00Z", kind: "needs_human", message: SECRET, allowedActions: ["abort"] });
    run(6, null, []);
    assert.deepEqual(collect(root).runs.map((r) => [r.runId, r.result]), [["issue-6", "unknown"], ["issue-7", "waiting"], ["issue-8", "ended"], ["issue-9", "running"], ["issue-10", "running"]]);
  });

  it("壊れた記録があっても、読めたものを数えて続け、読めない数を示す", () => {
    const { root, run } = runs();
    const dir = run(1, "done", success);
    appendFileSync(join(outDir(root, "issue-1"), "events.jsonl"), `{"${SECRET}\n{"type":"${SECRET}"}\n`);
    mkdirSync(join(dir, "stops"));
    writeFileSync(join(dir, "stops", "001.json"), `{"message":"${SECRET}"}`);
    writeClosed(dir, { stopId: "001", closedAt: "2026-12-28T00:00:00Z", reason: "resumed", replyId: "001" });
    writeFileSync(join(run(2, null, []), "state.json"), SECRET);
    run(3, "done", success);
    const report = collect(root);
    assert.deepEqual(report.runs.map((r) => [r.result, r.unreadable]), [["succeeded", 3], ["unknown", 1], ["succeeded", 0]]);
    assert.equal(report.total.unattended, 1, "読めない停止があれば、人の対応なしとは言えない");
    assert.match(format(report), /issue-1[\s\S]*読めない記録: 3/);
  });

  it("表示にも JSON にも、案件の文章を出さない。記録も変えない", () => {
    const { root, run } = runs();
    const dir = run(1, "waiting_human", [...success, { type: "log", level: "info", message: SECRET }, { type: "error", error: error(SECRET) }], 1);
    writeStop(dir, { runId: "issue-1", createdAt: "2026-12-28T00:00:00Z", kind: "blocked", message: SECRET, allowedActions: ["resume"], blockers: [{ id: "b1", kind: "other", question: SECRET, evidence: SECRET, impact: SECRET, options: [{ label: SECRET, description: SECRET }] }] });
    const files = () => readdirSync(root, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => [f.name, readFileSync(join(f.parentPath, f.name), "utf8")]);
    const before = files();
    const report = collect(root);
    for (const out of [format(report), JSON.stringify(report)]) {
      assert.ok(!out.includes(SECRET), out);
      assert.ok(!out.includes(root), "置き場所にも、案件の名前が入りうる");
    }
    assert.deepEqual(files(), before);
  });
});
