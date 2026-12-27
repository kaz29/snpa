import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import {
  RunRequest, Status, OrchestratorEvent, parseEventsJsonl, stateFromExitCode, isRetryable, EXIT_CODES,
} from "../src/schema.js";
import { Receipt, Reply, SeqId, Stop, StopClosed, StopDraft } from "../src/human-loop.js";

const read = (p: string) => readFileSync(p, "utf8");

// request（new / resume）
const req = RunRequest.parse(JSON.parse(read("fixtures/request.json")));
assert.equal(req.git.draftPr, true); // default 適用
assert.deepEqual(req.resolutions, []);
assert.equal(req.loopStart, 0);
assert.equal(req.instructions, undefined);
const resume = RunRequest.parse(JSON.parse(read("fixtures/request.resume.json")));
assert.equal(resume.resolutions[0]?.blockerId, "b1");
assert.equal(resume.loopStart, 2);
assert.ok(resume.instructions);

// status
const succeeded = Status.parse(JSON.parse(read("fixtures/status.succeeded.json")));
const exceeded = Status.parse(JSON.parse(read("fixtures/status.loop_exceeded.json")));
assert.equal(exceeded.exitCode, EXIT_CODES.loop_exceeded);
const blocked = Status.parse(JSON.parse(read("fixtures/status.blocked.json")));
assert.equal(blocked.state, "blocked");
assert.equal(blocked.exitCode, EXIT_CODES.blocked);
assert.equal(blocked.blockers.length, 1);

// events（sandbox側）
const ok = parseEventsJsonl(read("fixtures/events.jsonl"));
assert.equal(ok.errors.length, 0, JSON.stringify(ok.errors));
assert.equal(ok.events.length, 11);
assert.deepEqual(ok.events.map((e) => e.seq), [...ok.events.keys()], "seq は 0 始まりの連番");
const testsRan = { ...ok.events.find((e) => e.type === "tests_ran")!, passed: undefined, failed: undefined };
assert.equal(parseEventsJsonl(JSON.stringify(testsRan)).errors.length, 0, "件数は省略できる");
assert.equal(parseEventsJsonl(JSON.stringify({ ...testsRan, ok: undefined })).errors.length, 1, "成否は必須");
const bad = parseEventsJsonl('{"type":"nope"}\nnot json\n');
assert.equal(bad.errors.length, 2);

// events（オーケストレーター側）
const orch = read("fixtures/orchestrator-events.jsonl").split("\n").filter(Boolean).map((l) => OrchestratorEvent.parse(JSON.parse(l)));
assert.equal(orch.length, 6);

// runId は issue-<N>（issue 番号・ブランチ・パスと一致し、同じ run のフィクスチャ同士で揃う）
for (const r of [req, resume]) {
  assert.match(r.runId, /^issue-\d+$/);
  assert.equal(r.runId, `issue-${r.issue.id}`);
  assert.equal(r.git.branch, `ai/${r.runId}`);
  assert.equal(r.outputDir, `/runs/${r.runId}/out`);
  assert.equal(r.workdir, `/runs/${r.runId}/work`);
}
for (const s of [succeeded, exceeded, blocked]) assert.equal(s.branch, `ai/${s.runId}`);
assert.equal(succeeded.runId, req.runId);
assert.equal(blocked.runId, resume.runId);
assert.ok(ok.events.every((e) => e.runId === req.runId));
assert.ok(orch.every((e) => e.runId === resume.runId));

// 人とのやり取り（stops / replies / receipts）
const json = (p: string) => JSON.parse(read(`fixtures/${p}`));
const stop = Stop.parse(json("stop.json"));
const draft = StopDraft.parse(json("stop-draft.json"));
const closed = StopClosed.parse(json("stop-closed.json"));
const reply = Reply.parse(json("reply.json"));
const accepted = Receipt.parse(json("receipt.accepted.json"));
const rejected = Receipt.parse(json("receipt.rejected.json"));
assert.equal(stop.runId, blocked.runId);
assert.equal(reply.runId, stop.runId);
for (const x of [draft, closed, reply, accepted, rejected]) assert.equal(x.stopId, stop.stopId);
assert.deepEqual(stop.blockers, blocked.blockers);
assert.equal(closed.replyId, accepted.replyId);

assert.throws(() => Stop.parse({ ...stop, blockers: [] }), "blocked は質問が必須");
assert.deepEqual(Stop.parse({ ...stop, kind: "failed", blockers: undefined }).blockers, []);
assert.throws(() => Stop.parse({ ...stop, allowedActions: [] }));
for (const reason of ["resumed", "aborted"]) assert.throws(() => StopClosed.parse({ ...closed, reason, replyId: undefined }));
for (const reason of ["restarted", "superseded", "issue_closed"]) StopClosed.parse({ ...closed, reason, replyId: undefined });
assert.throws(() => Receipt.parse({ ...rejected, reason: undefined }), "rejected は理由が必須");
Receipt.parse({ ...rejected, stopId: undefined }); // 回答から stopId を読み取れなかった場合
for (const repliedBy of ["", "a b", "a\nX: y", "kaz29\n", "あ", "a".repeat(65)]) assert.throws(() => Reply.parse({ ...reply, repliedBy }));
for (const repliedBy of ["kaz29", "a.b_c-d@example.com", "a".repeat(64)]) Reply.parse({ ...reply, repliedBy });
for (const id of ["001", "010", "100", "999", "1000"]) SeqId.parse(id);
for (const id of ["", "1", "01", "000", "0001", "0100", "001\n", "../001"]) assert.throws(() => SeqId.parse(id), id);

// 不正入力は弾く
assert.throws(() => RunRequest.parse({ ...req, runId: "a b/c" }));
assert.equal(RunRequest.parse({ ...req, issue: { title: "t" } }).issue.id, undefined, "issue 番号は省略できる");
assert.throws(() => RunRequest.parse({ ...req, issue: { id: "", title: "t" } }), "空の番号は不正");
assert.throws(() => RunRequest.parse({ ...req, issue: { id: "1" } }), "題名は必須");
assert.throws(() => RunRequest.parse({ ...req, maxLoops: 0 }));
assert.equal(RunRequest.parse({ ...req, loopStart: req.maxLoops }).loopStart, req.maxLoops);
assert.throws(() => RunRequest.parse({ ...req, loopStart: req.maxLoops + 1 }), "loopStart は maxLoops 以下");
assert.throws(() => RunRequest.parse({ ...req, loopStart: -1 }));
assert.throws(() => RunRequest.parse({ ...req, instructions: "" }));
assert.throws(() => RunRequest.parse({ ...req, schemaVersion: 2 }));
assert.throws(() => RunRequest.parse({ ...req, git: { ...req.git, branch: "" } }), "branch は必須");
assert.throws(() => RunRequest.parse({ ...req, git: { ...req.git, baseSha: "zzz" } }), "SHA 形式");
assert.throws(() => Status.parse({ ...blocked, blockers: [{ id: "", kind: "other", question: "?" }] }));

// 終了コード対応
assert.equal(stateFromExitCode(0), "succeeded");
assert.equal(stateFromExitCode(20), "loop_exceeded");
assert.equal(stateFromExitCode(40), "blocked");
assert.equal(stateFromExitCode(130), "cancelled");
assert.equal(stateFromExitCode(10), "failed");
assert.equal(isRetryable(10), true);
assert.equal(isRetryable(30), false);
assert.equal(isRetryable(40), false);
const failed = (retryable: boolean) => ({ state: "failed" as const, error: { code: "X", message: "x", retryable } });
assert.equal(isRetryable(1), true, "status が無く不明なら再試行する");
assert.equal(isRetryable(-1, null), true);
assert.equal(isRetryable(1, { state: "running", error: null }), true, "最終状態を書かずに落ちた");
assert.equal(isRetryable(1, { state: "failed", error: null }), true);
assert.equal(isRetryable(1, failed(false)), false);
assert.equal(isRetryable(10, failed(true)), true);
assert.equal(isRetryable(10, failed(false)), false, "コード 10 でも retryable: false なら再試行しない");
assert.equal(isRetryable(30, failed(true)), false);
assert.equal(isRetryable(40, failed(true)), true, "状態は status.json を正とする");
assert.equal(isRetryable(10, { state: "succeeded", error: null }), false);

console.log("all fixtures OK");
