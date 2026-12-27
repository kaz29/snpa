import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { writeStop } from "@snpa/common";
import { T, body, clock, dirOf, eventsOf, lastStop, requestOf, settle, setup, stateOf } from "./helpers.js";

const INTERVAL = 60_000;
const DAY = 24 * 60 * 60_000;

function prepare(over: Record<string, unknown> = {}) {
  const c = clock();
  const s = setup({ sandbox: { cleanIntervalMs: INTERVAL }, ...over }, { now: c.now });
  const pass = async (ms: number) => {
    c.ms += ms;
    await settle(s.orch);
  };
  const add = async (number: number, title = "ok") => {
    s.tracker.add({ number, title, body, labels: ["ai:ready"] });
    await settle(s.orch);
  };
  return { s, c, pass, add, exists: (n: number) => existsSync(dirOf(s, n)) };
}

describe("runs/ の保持期間", () => {
  it("閉じてから 14 日たった issue の run だけを消す。開き直して閉じたら数え直す", T, async () => {
    const { s, pass, add, exists } = prepare();
    for (const n of [1, 2, 3]) await add(n);
    s.tracker.close("1");
    s.tracker.close("3");
    await pass(13 * DAY);
    s.tracker.reopen("3");
    s.tracker.close("3");
    assert.deepEqual([exists(1), exists(2), exists(3)], [true, true, true]);
    await pass(DAY);
    assert.deepEqual([exists(1), exists(2), exists(3)], [false, true, true], "2 は開いたまま");
    assert.equal(existsSync(join(s.config.runsRoot, ".trash")), false);
    await pass(12 * DAY);
    assert.equal(exists(3), true);
    await pass(DAY);
    assert.deepEqual([exists(2), exists(3)], [true, false]);
  });

  it("保持期間が過ぎるまでは、issue を何度も確かめない", T, async () => {
    const { s, pass, add } = prepare();
    await add(1);
    await pass(INTERVAL);
    let calls = 0;
    const getIssue = s.tracker.getIssue.bind(s.tracker);
    s.tracker.getIssue = (id) => (calls++, getIssue(id));
    s.tracker.close("1");
    await pass(INTERVAL); // volume の片付けのために確かめる
    calls = 0;
    for (let i = 0; i < 5; i++) await pass(INTERVAL);
    assert.equal(calls, 0);
  });

  it("消した後に開き直すと、リモートのブランチの続きから新しい run として始まる", T, async () => {
    const { s, pass, add, exists } = prepare();
    await add(1);
    const before = s.remoteLog("ai/issue-1");
    s.tracker.close("1");
    await pass(14 * DAY);
    assert.equal(exists(1), false);

    s.tracker.reopen("1");
    s.tracker.humanLabels("1", "ai:ready");
    await settle(s.orch);
    assert.equal(stateOf(s, 1).status, "done");
    assert.equal(requestOf(s, 1).mode, "new");
    assert.equal(eventsOf(s, 1)[0]!.seq, 0, "イベントの連番も最初から");
    assert.ok(s.remoteLog("ai/issue-1").endsWith(before), "前のコミットを残す");
  });

  it("回答待ちのまま閉じた issue は、停止を閉じてラベルを外してから消す", T, async () => {
    const { s, pass, add, exists } = prepare();
    await add(1, "[blocked]");
    assert.equal(lastStop(s, 1).kind, "blocked");
    await pass(30 * DAY);
    assert.equal(exists(1), true, "開いていれば、長く待っていても残す");

    s.tracker.close("1");
    await pass(INTERVAL);
    s.tracker.failNext("setLabels", 1);
    await pass(14 * DAY);
    assert.equal(exists(1), true, "ラベルを外せるまでは残す");
    await pass(INTERVAL);
    assert.equal(exists(1), false);
    assert.deepEqual(s.tracker.labelsOf("1"), []);
  });

  it("volume を片付けられない run と、state.json が壊れた run は残す", T, async () => {
    const { s, pass, add, exists } = prepare();
    await add(1);
    await add(2);
    writeFileSync(join(dirOf(s, 1), "clean-fail"), "");
    writeFileSync(join(dirOf(s, 2), "state.json"), "{");
    s.tracker.close("1");
    s.tracker.close("2");
    await pass(20 * DAY);
    assert.deepEqual([exists(1), exists(2)], [true, true]);
    assert.equal(readFileSync(join(dirOf(s, 2), "state.json"), "utf8"), "{");
  });

  it("着手前に止まった run（state.json なし）も消す。閉じた時刻が分からなければ残す", T, async () => {
    const { s, c, pass, exists } = prepare();
    for (const number of [1, 2]) {
      s.tracker.add({ number });
      mkdirSync(dirOf(s, number), { recursive: true });
      writeStop(dirOf(s, number), { runId: `issue-${number}`, createdAt: c.now().toISOString(), kind: "needs_human", message: "x", allowedActions: ["abort"], blockers: [] });
      s.tracker.close(String(number));
    }
    s.tracker.issues.get("2")!.closedAt = null;
    await pass(14 * DAY);
    assert.deepEqual([exists(1), exists(2)], [false, true]);
  });

  it("消す途中で落ちた残りは、次の機会に消す", T, async () => {
    const { s, pass } = prepare();
    const left = join(s.config.runsRoot, ".trash", "issue-9-1");
    mkdirSync(left, { recursive: true });
    writeFileSync(join(left, "state.json"), "{}");
    s.orch.recover();
    await pass(INTERVAL);
    assert.equal(existsSync(left), false);
  });

  it("runsRetentionDays が null なら消さない", T, async () => {
    const { s, pass, add, exists } = prepare({ runsRetentionDays: null });
    await add(1);
    s.tracker.close("1");
    await pass(1000 * DAY);
    assert.equal(exists(1), true);
  });
});
