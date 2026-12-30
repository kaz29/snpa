import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { writeDraft } from "@snpa/common";
import { BIN, killAll, noPty, start } from "./follow-display.js";
import { ago, close, ended, linesOf, MINUTE, putStatus, putStop, screen, snapshot, tmp, write } from "./list-helpers.js";

/* 一覧に、回答案を作成中か、作成済みか、作れなかったかを添える（docs/specs/issue-227.md） */

const snpa = (...args: string[]) => spawnSync(process.execPath, [BIN, ...args], { encoding: "utf8", timeout: 20_000 });

function list(...args: string[]): string {
  const r = snpa("status", ...args);
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

function row(out: string, name: string): string {
  const lines = linesOf(out, name);
  assert.equal(lines.length, 1, `${name} の行は 1 行:\n${out}`);
  return lines[0]!;
}

let seq = 0;
/** <runDir>/orchestrator-events.jsonl に足す */
function record(runDir: string, ...events: object[]) {
  mkdirSync(runDir, { recursive: true });
  const runId = runDir.split("/").at(-1)!;
  appendFileSync(
    join(runDir, "orchestrator-events.jsonl"),
    events.map((e) => `${JSON.stringify({ schemaVersion: 1, runId, seq: seq++, ts: ago(0), ...e })}\n`).join(""),
  );
}
const started = (stopId = "001", expiresInMs = 5 * MINUTE) => ({ type: "draft_started", stopId, round: 1, expiresAt: ago(-expiresInMs) });
const failed = (stopId = "001", message = "失敗の理由の本文") => ({ type: "draft_failed", stopId, message });
const written = (stopId = "001") => ({ type: "draft_written", stopId, round: 1 });
const recorded = (stopId = "001") => ({ type: "stop_recorded", stopId, kind: "blocked" });

/** blocked で止まっている run */
function blocked(root: string, name: string, ...events: object[]) {
  const dir = join(root, name);
  putStatus(dir, ended("blocked"));
  const stop = putStop(dir);
  if (events.length) record(dir, recorded(stop.stopId), ...events);
  return { dir, stop };
}
const draft = (dir: string, stopId = "001") =>
  writeDraft(dir, { stopId, createdAt: ago(0), proposals: [{ blockerId: "q1", answer: "回答案の本文", rationale: "理由の本文" }] });

const HAS = /前に停止、回答案あり$/;
const FAILED = /前に停止、回答案は作れませんでした$/;
const CREATING = /前に停止、回答案を作成中$/;
/** 何も添えない */
const PLAIN = /質問 2 件 +\d+ 分( \d+ 秒)?前に停止$/;

describe("status: 一覧の回答案の状況", () => {
  it("draft.json が読めれば「回答案あり」。記録が無くても、最後の記録が失敗でも同じ", () => {
    const root = tmp();
    draft(blocked(root, "issue-1", started(), written()).dir);
    draft(blocked(root, "issue-2").dir);
    draft(blocked(root, "issue-3", started(), failed()).dir);
    const out = list(root);
    for (const name of ["issue-1", "issue-2", "issue-3"]) assert.match(row(out, name), HAS);
  });

  it("draft.json が壊れていれば、記録が何であっても添えない", () => {
    const root = tmp();
    write(join(blocked(root, "issue-1", started()).dir, "stops", "001.draft.json"), "{");
    write(join(blocked(root, "issue-2", started(), failed()).dir, "stops", "001.draft.json"), "{}");
    const out = list(root);
    assert.match(row(out, "issue-1"), PLAIN);
    assert.match(row(out, "issue-2"), PLAIN);
  });

  it("その停止の最後の記録が draft_failed なら「回答案は作れませんでした」。失敗の理由は出さない", () => {
    const root = tmp();
    blocked(root, "issue-1", started(), failed());
    blocked(root, "issue-2", failed());
    const out = list(root);
    assert.match(row(out, "issue-1"), FAILED);
    assert.match(row(out, "issue-2"), FAILED);
    assert.doesNotMatch(out, /失敗の理由の本文/);
  });

  it("最後の記録が draft_started で期限の前なら「回答案を作成中」。失敗の後の作り直しも同じ", () => {
    const root = tmp();
    blocked(root, "issue-1", started());
    blocked(root, "issue-2", started(), failed(), started());
    const out = list(root);
    assert.match(row(out, "issue-1"), CREATING);
    assert.match(row(out, "issue-2"), CREATING);
  });

  it("期限切れ、記録の無い古い停止、往復の上限では添えない", () => {
    const root = tmp();
    blocked(root, "issue-1", started("001", -1_000));
    blocked(root, "issue-2");
    record(join(root, "issue-3"), { type: "proposal_round_limit", round: 4 });
    blocked(root, "issue-3");
    const out = list(root);
    for (const name of ["issue-1", "issue-2", "issue-3"]) assert.match(row(out, name), PLAIN);
  });

  it("前の停止の記録は使わない", () => {
    const root = tmp();
    for (const [name, last] of [["issue-1", started()], ["issue-2", failed()]] as const) {
      const { dir, stop } = blocked(root, name, last);
      close(dir, stop, "resumed");
      putStop(dir);
      record(dir, recorded("002"));
    }
    const out = list(root);
    assert.match(row(out, "issue-1"), PLAIN);
    assert.match(row(out, "issue-2"), PLAIN);
  });

  it("記録を読めなければ添えず、行は出す", () => {
    const root = tmp();
    const a = blocked(root, "issue-1");
    mkdirSync(join(a.dir, "orchestrator-events.jsonl"));
    const b = blocked(root, "issue-2");
    write(join(b.dir, "orchestrator-events.jsonl"), "{ broken\n\0\0\n");
    const out = list(root);
    assert.match(row(out, "issue-1"), PLAIN);
    assert.match(row(out, "issue-2"), PLAIN);
    assert.match(out, /回答待ち 2/);
  });

  it("壊れた行が混ざっていても、読める行から決める", () => {
    const root = tmp();
    for (const [name, event] of [["issue-1", started()], ["issue-2", failed()]] as const) {
      const { dir } = blocked(root, name);
      const path = join(dir, "orchestrator-events.jsonl");
      appendFileSync(path, "{ broken\n");
      record(dir, recorded(), event);
      appendFileSync(path, 'null\n{"type":"unknown"}\n{"schemaVersion":1,"type":"draft_');
    }
    const out = list(root);
    assert.match(row(out, "issue-1"), CREATING);
    assert.match(row(out, "issue-2"), FAILED);
  });

  it("未解決の blocked だけに添える。区分、並び順、件数は変えない", () => {
    const root = tmp();
    const resolved = blocked(root, "a-resolved", started());
    close(resolved.dir, resolved.stop, "resumed");
    draft(resolved.dir);
    putStop(join(root, "b-loop"), { kind: "loop_exceeded" });
    record(join(root, "b-loop"), started());
    putStop(join(root, "c-failed"), { kind: "failed" });
    record(join(root, "c-failed"), failed());
    blocked(root, "d-blocked", started());
    putStatus(join(root, "e-status-only"), ended("blocked"));
    record(join(root, "e-status-only"), started());
    const before = snapshot(root);
    const out = list(root);
    for (const name of ["a-resolved", "b-loop", "c-failed", "e-status-only"]) assert.doesNotMatch(row(out, name), /回答案/);
    assert.match(row(out, "d-blocked"), CREATING);
    assert.match(out, /回答待ち 4 ・ 再開待ち 1/);
    const at = ["b-loop", "c-failed", "d-blocked", "e-status-only", "a-resolved"].map((n) => out.indexOf(n));
    assert.deepEqual(at, [...at].sort((x, y) => x - y), out);
    assert.deepEqual(snapshot(root), before, "読むだけ");
  });
});

describe("status --follow: 一覧の回答案の状況", { skip: noPty }, () => {
  afterEach(killAll);

  it("作成中から作れなかったへの変化を、画面に反映する", async () => {
    const root = tmp();
    const { dir } = blocked(root, "issue-1", started());
    const f = start([BIN, "status", "--follow", root], { tty: true });
    const shows = (re: RegExp) => f.waitFor((o) => re.test(screen(o, 160, 50).text), String(re));
    await shows(/回答案を作成中/);
    record(dir, failed());
    await shows(/回答案は作れませんでした/);
    assert.equal((await f.interrupt()).code, 0, f.out());
  });
});
