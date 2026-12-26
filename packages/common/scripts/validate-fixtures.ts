import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import {
  RunRequest, Status, OrchestratorEvent, parseEventsJsonl, stateFromExitCode, isRetryable, EXIT_CODES,
} from "../src/schema.js";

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
const bad = parseEventsJsonl('{"type":"nope"}\nnot json\n');
assert.equal(bad.errors.length, 2);

// events（オーケストレーター側）
const orch = read("fixtures/orchestrator-events.jsonl").split("\n").filter(Boolean).map((l) => OrchestratorEvent.parse(JSON.parse(l)));
assert.equal(orch.length, 4);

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

// 不正入力は弾く
assert.throws(() => RunRequest.parse({ ...req, runId: "a b/c" }));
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
