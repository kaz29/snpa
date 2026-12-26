import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { readStops, writeReply } from "@agent-sandbox/common";
import type { Orchestrator } from "../src/orchestrator/orchestrator.js";
import { saveState } from "../src/orchestrator/state.js";
import { T, attemptsOf, body, clock, closings, dirOf, eventsOf, lastStop, receiptOf, reply, requestOf, settle, setup, sh, sleep, stateOf, type Setup } from "./helpers.js";

/** issue を止まるところまで進める */
async function stopped(s: Setup, n: number, scenario: string) {
  s.tracker.add({ number: n, title: `[${scenario}]`, body, labels: ["ai:ready"] });
  await settle(s.orch);
}
const fix = (s: Setup, n: number) => (s.tracker.issues.get(String(n))!.title = "[ok]"); // 原因が直った想定
const count = (text: string, re: RegExp) => [...text.matchAll(re)].length;
/** 新しいプロセスで起動し直した想定 */
function restart(s: Setup): Orchestrator {
  const orch = s.make();
  orch.recover();
  return orch;
}

describe("e2e: 停止と回答（stops / replies / receipts）", { concurrency: 4 }, () => {
  it("blocked: 停止と回答案を書く → 不正な回答は却下 → 書き直した回答を仕様に反映して完了", T, async () => {
    const s = setup();
    await stopped(s, 1, "blocked");
    assert.deepEqual(s.tracker.labelsOf("1"), ["ai:blocked"]);
    const stop = lastStop(s, 1);
    assert.equal(stop.kind, "blocked");
    assert.deepEqual(stop.allowedActions, ["resume", "abort"]);
    const draft = readStops(dirOf(s, 1))[0]!.draft;
    assert.ok(draft?.ok);
    assert.equal(draft.value.proposals[0]!.answer, "最大100、既定20（AI案）");
    const st = stateOf(s, 1);
    assert.deepEqual([st.status, st.currentStopId, st.round, st.pendingLabel], ["waiting_human", "001", 1, undefined]);
    // issue には種類と場所だけを書き、質問や回答案は載せない
    assert.equal(s.tracker.comments.get("1")!.length, 1);
    const comment = s.tracker.lastComment("1")!.body;
    assert.match(comment, /blocked.*\n.*issue-1\/stops\/001\.json/);
    assert.doesNotMatch(comment, /ページサイズ|AI案/);

    await settle(s.orch);
    assert.equal(s.proposer.calls, 1, "回答が無い間は動かない");

    const bad = reply(s, 1, { answers: [{ blockerId: "b1", answer: " " }] });
    await settle(s.orch);
    assert.match(receiptOf(s, 1, bad)!.reason!, /回答が空です: b1/);
    assert.deepEqual(closings(s, 1), [null]);
    assert.deepEqual(s.tracker.labelsOf("1"), ["ai:blocked"]);

    const good = reply(s, 1);
    await settle(s.orch);
    assert.equal(receiptOf(s, 1, good)!.result, "accepted");
    assert.deepEqual(closings(s, 1), ["resumed"]);
    assert.deepEqual(s.tracker.labelsOf("1"), ["ai:review"]);
    assert.match(s.remoteFile("ai/issue-1", "docs/spec/x.md"), /承認: kaz29）[\s\S]*最大50、既定10/);
    assert.match(s.remoteLog("ai/issue-1"), new RegExp(`Approved-by: kaz29\nAI-Proposed: true\nReply-Key: ${stop.uid}/${good}`));
    assert.deepEqual(requestOf(s, 1).resolutions.map((r) => [r.blockerId, r.answer, r.approvedBy]), [["b1", "最大50、既定10", "kaz29"]]);
    assert.deepEqual(
      eventsOf(s, 1).map((e) => e.type),
      ["branch_created", "stop_recorded", "draft_written", "reply_rejected", "reply_accepted", "resumed"],
    );
  });

  for (const [scenario, kind, label] of [
    ["loop", "loop_exceeded", "ai:loop-exceeded"],
    ["fatal10", "failed", "ai:failed"],
    ["cancelled", "needs_human", "ai:needs-human"],
  ] as const) {
    it(`${kind}: resume は回数を 0 に戻し、人の push を取り込んで再開する`, T, async () => {
      const s = setup();
      await stopped(s, 2, scenario);
      assert.deepEqual(s.tracker.labelsOf("2"), [label]);
      assert.equal(lastStop(s, 2).kind, kind);
      saveState(s.config.runsRoot, { ...stateOf(s, 2), retries: 1, round: 2, loopStart: 4 });
      const w = join(s.root, "human");
      sh(s.root, "clone", "-q", "-b", "ai/issue-2", s.config.repo.cloneUrl, w);
      sh(w, "-c", "user.name=h", "-c", "user.email=h@h", "commit", "-q", "--allow-empty", "-m", "human fix");
      sh(w, "push", "-q", "origin", "HEAD");

      fix(s, 2);
      const id = reply(s, 2, { instructions: "小さく直す" });
      await settle(s.orch);
      assert.equal(receiptOf(s, 2, id)!.result, "accepted");
      assert.deepEqual(s.tracker.labelsOf("2"), ["ai:review"]);
      assert.deepEqual(closings(s, 2), ["resumed"]);
      const req = requestOf(s, 2);
      assert.deepEqual([req.mode, req.loopStart, req.instructions], ["resume", 0, "小さく直す"]);
      const st = stateOf(s, 2);
      assert.deepEqual([st.status, st.retries, st.round, st.instructions], ["done", 0, 0, undefined]);
      assert.match(s.remoteLog("ai/issue-2"), /human fix/);
      assert.doesNotMatch(s.remoteLog("ai/issue-2"), /Reply-Key/);
    });
  }

  for (const scenario of ["blocked", "loop", "fatal10", "cancelled"]) {
    it(`abort（${scenario}）: sandbox を起動せずに終え、ラベルをすべて外す。ai:ready で仕切り直せる`, T, async () => {
      const s = setup();
      await stopped(s, 3, scenario);
      const id = reply(s, 3, { action: "abort" });
      await settle(s.orch);
      assert.equal(receiptOf(s, 3, id)!.result, "accepted");
      assert.deepEqual(closings(s, 3), ["aborted"]);
      assert.deepEqual(s.tracker.labelsOf("3"), []);
      assert.equal(s.tracker.issues.get("3")!.state, "open");
      assert.equal(stateOf(s, 3).status, "done");
      assert.equal(attemptsOf(s, 3), 1);
      await settle(restart(s));
      assert.equal(attemptsOf(s, 3), 1, "再起動しても動かない");

      fix(s, 3);
      s.tracker.humanLabels("3", "ai:ready");
      await settle(s.orch);
      assert.deepEqual(s.tracker.labelsOf("3"), ["ai:review"]);
    });
  }

  it("着手処理中の停止は abort のみ。同じ理由では停止もコメントも増えない", T, async () => {
    const s = setup();
    s.tracker.add({ number: 4, title: "[ok]", body: "説明だけ", labels: ["ai:ready"] });
    s.tracker.failNext("setLabels", 2); // 1 回目の停止と、その後のやり直しが失敗する
    await s.orch.tick();
    await s.orch.tick();
    assert.deepEqual(s.tracker.labelsOf("4"), ["ai:ready"]);
    await settle(s.orch);
    assert.deepEqual(s.tracker.labelsOf("4"), ["ai:needs-human"]);
    assert.deepEqual(lastStop(s, 4).allowedActions, ["abort"]);
    s.tracker.humanLabels("4", "ai:ready"); // 直さずに付け直した
    await settle(restart(s));
    assert.deepEqual(closings(s, 4), [null]);
    assert.equal(s.tracker.comments.get("4")!.length, 1);

    const no = reply(s, 4);
    await settle(s.orch);
    assert.match(receiptOf(s, 4, no)!.reason!, /resume を使えません/);

    s.tracker.failNext("setLabels", 1); // state が無いので、ラベルを外せるまで確定しない
    const id = reply(s, 4, { action: "abort" });
    await s.orch.tick();
    assert.equal(receiptOf(s, 4, id), null);
    await settle(s.orch);
    assert.equal(receiptOf(s, 4, id)!.result, "accepted");
    assert.deepEqual(closings(s, 4), ["aborted"]);
    assert.deepEqual(s.tracker.labelsOf("4"), []);
    assert.equal(existsSync(join(dirOf(s, 4), "state.json")), false);
  });

  it("着手処理中の停止は、直して ai:ready を付け直すと restarted で閉じて始まる", T, async () => {
    const s = setup();
    s.tracker.add({ number: 5, title: "[ok]", body: "説明だけ", labels: ["ai:ready"] });
    await settle(s.orch);
    s.tracker.issues.get("5")!.body = body;
    s.tracker.humanLabels("5", "ai:ready");
    await settle(s.orch);
    assert.deepEqual(closings(s, 5), ["restarted"]);
    assert.deepEqual(s.tracker.labelsOf("5"), ["ai:review"]);
    assert.equal(requestOf(s, 5).mode, "new");
  });

  it("回答案の作成に失敗しても blocked のまま残り、人の回答で再開できる", T, async () => {
    const s = setup();
    s.proposer.propose = async () => {
      throw new Error("proposer down");
    };
    await stopped(s, 6, "blocked");
    assert.deepEqual(s.tracker.labelsOf("6"), ["ai:blocked"]);
    assert.equal(readStops(dirOf(s, 6))[0]!.draft, null);
    assert.ok(eventsOf(s, 6).some((e) => e.type === "draft_failed" && /proposer down/.test(e.message)));
    reply(s, 6);
    await settle(s.orch);
    assert.deepEqual(s.tracker.labelsOf("6"), ["ai:review"]);
  });

  it("往復の上限では回答案を作らないが、人の回答で再開できる", T, async () => {
    const s = setup({ maxProposalRounds: 1 });
    await stopped(s, 7, "blocked");
    const st = stateOf(s, 7);
    // 回答後にもう一度 blocked になった状態を作る（偽 sandbox は resolutions があると止まらない）
    reply(s, 7);
    const start = s.runner.start.bind(s.runner);
    s.runner.start = (req) => start({ ...req, resolutions: [] });
    await settle(s.orch);
    s.runner.start = start;
    assert.equal(st.round, 1);
    assert.deepEqual(closings(s, 7), ["resumed", null]);
    assert.equal(lastStop(s, 7).kind, "blocked");
    assert.match(lastStop(s, 7).message, /上限（1回）/);
    assert.equal(s.proposer.calls, 1);
    assert.deepEqual(s.tracker.labelsOf("7"), ["ai:blocked"]);
    reply(s, 7);
    await settle(s.orch);
    assert.deepEqual(s.tracker.labelsOf("7"), ["ai:review"]);
  });

  for (const at of ["before", "after"] as const) {
    it(`仕様の push の${at === "before" ? "前" : "後"}で落ちても、二重に追記しない`, T, async () => {
      const s = setup();
      await stopped(s, 8, "blocked");
      const id = reply(s, 8);
      s.git.hangPush = at;
      void s.orch.tick(); // ここで落ちた想定（以後この orch は使わない）
      while (!s.git.hung) await sleep(20);
      s.git.hangPush = null;
      assert.equal(stateOf(s, 8).status, "waiting_human");
      assert.equal(receiptOf(s, 8, id), null);

      await settle(restart(s));
      assert.deepEqual(s.tracker.labelsOf("8"), ["ai:review"]);
      assert.equal(receiptOf(s, 8, id)!.result, "accepted");
      assert.equal(count(s.remoteFile("ai/issue-8", "docs/spec/x.md"), /確定事項/g), 1);
      assert.equal(count(s.remoteLog("ai/issue-8"), /Reply-Key:/g), 1);
      assert.equal(stateOf(s, 8).resolutions.length, 1);
      assert.equal(attemptsOf(s, 8), 2);
    });
  }

  it("確定した後、記録の前に落ちても、同じ回答をもう一度適用しない", T, async () => {
    const s = setup();
    await stopped(s, 9, "blocked");
    const id = reply(s, 9, { instructions: "指示" });
    const setLabels = s.tracker.setLabels;
    s.tracker.setLabels = () => new Promise(() => {});
    void s.orch.tick();
    while (stateOf(s, 9).status !== "running") await sleep(20);
    s.tracker.setLabels = setLabels;
    rmSync(join(dirOf(s, 9), "receipts"), { recursive: true });
    rmSync(join(dirOf(s, 9), "stops", "001.closed.json"));

    const orch = restart(s);
    assert.equal(receiptOf(s, 9, id)!.result, "accepted", "lastClosed から補う");
    assert.deepEqual(closings(s, 9), ["resumed"]);
    await settle(orch);
    assert.deepEqual(s.tracker.labelsOf("9"), ["ai:review"]);
    assert.equal(count(s.remoteFile("ai/issue-9", "docs/spec/x.md"), /確定事項/g), 1);
    assert.equal(stateOf(s, 9).resolutions.length, 1);
    assert.equal(attemptsOf(s, 9), 2);
    assert.equal(requestOf(s, 9).instructions, "指示", "再起動後も指示を渡す");
  });

  it("反映の失敗は、間隔を空けてやり直す", T, async () => {
    const c = clock();
    const s = setup({ retryBackoffMs: 1_000 }, { now: c.now });
    await stopped(s, 10, "blocked");
    const id = reply(s, 10);
    s.git.failSync(1);
    await settle(s.orch);
    assert.equal(receiptOf(s, 10, id), null, "未処理のまま残る");
    assert.equal(stateOf(s, 10).status, "waiting_human");
    c.ms += 1_000;
    await settle(s.orch);
    assert.equal(receiptOf(s, 10, id)!.result, "accepted");
    assert.deepEqual(s.tracker.labelsOf("10"), ["ai:review"]);
  });

  it("再開時のラベルの更新に失敗しても起動し、次の tick で反映する", T, async () => {
    const s = setup();
    await stopped(s, 11, "cancelled");
    s.tracker.issues.get("11")!.title = "[stall]";
    reply(s, 11);
    s.tracker.failNext("setLabels", 1);
    await s.orch.tick();
    assert.equal(s.orch.runningCount, 1);
    assert.deepEqual(s.tracker.labelsOf("11"), ["ai:needs-human"]);
    assert.equal(stateOf(s, 11).pendingLabel?.label, "ai:running");
    await s.orch.tick();
    assert.deepEqual(s.tracker.labelsOf("11"), ["ai:running"]);
    assert.equal(stateOf(s, 11).pendingLabel, undefined);
    s.orch.shutdown();
  });

  it("ラベルが needs-human のまま再起動しても、回答で再開した run は止めない", T, async () => {
    const s = setup();
    await stopped(s, 12, "cancelled");
    s.tracker.issues.get("12")!.title = "[stall]";
    reply(s, 12);
    s.tracker.failNext("setLabels", 1);
    await s.orch.tick();
    s.orch.shutdown();
    while (s.orch.runningCount > 0) {
      s.tracker.failNext("setLabels", 1);
      await s.orch.tick();
      await sleep(20);
    }
    assert.deepEqual(s.tracker.labelsOf("12"), ["ai:needs-human"]);
    fix(s, 12);
    s.tracker.failNext("setLabels", 1); // 再起動後の最初のやり直しも失敗する
    await settle(restart(s));
    assert.deepEqual(s.tracker.labelsOf("12"), ["ai:review"]);
  });

  it("完了時と中止時のラベルの更新漏れを、再起動後に反映する", T, async () => {
    const s = setup();
    s.tracker.add({ number: 13, title: "[ok]", body, labels: ["ai:ready"] });
    await s.orch.tick();
    s.tracker.failNext("setLabels", 1);
    while (s.orch.runningCount > 0) {
      await s.orch.tick();
      await sleep(20);
    }
    assert.deepEqual(s.tracker.labelsOf("13"), ["ai:running"]);
    await settle(restart(s));
    assert.deepEqual(s.tracker.labelsOf("13"), ["ai:review"]);

    await stopped(s, 14, "loop");
    reply(s, 14, { action: "abort" });
    s.tracker.failNext("setLabels", 1);
    await s.orch.tick();
    assert.deepEqual(s.tracker.labelsOf("14"), ["ai:loop-exceeded"]);
    s.tracker.humanLabels("14", "ai:ready"); // やり直す前に人が仕切り直した
    fix(s, 14);
    await settle(restart(s));
    assert.deepEqual(s.tracker.labelsOf("14"), ["ai:review"]);
  });

  it("コメントの投稿に失敗しても、停止と回答は進む", T, async () => {
    const s = setup();
    s.tracker.failNext("addComment", 1);
    await stopped(s, 15, "blocked");
    assert.deepEqual(s.tracker.labelsOf("15"), ["ai:blocked"]);
    assert.equal(s.tracker.comments.get("15"), undefined);
    reply(s, 15);
    await settle(s.orch);
    assert.deepEqual(s.tracker.labelsOf("15"), ["ai:review"]);
  });

  it("壊れた停止は作り直し、壊れたほうを superseded で閉じる", T, async () => {
    const s = setup();
    await stopped(s, 16, "blocked");
    const path = join(dirOf(s, 16), "stops", "001.json");
    const old = reply(s, 16);
    writeFileSync(path, "{ broken");
    await settle(restart(s));
    assert.equal(readFileSync(path, "utf8"), "{ broken");
    assert.deepEqual(closings(s, 16), ["superseded", null]);
    assert.match(receiptOf(s, 16, old)!.reason!, /superseded/);
    assert.equal(lastStop(s, 16).kind, "needs_human");
    assert.deepEqual(lastStop(s, 16).allowedActions, ["resume", "abort"]);
    assert.deepEqual(s.tracker.labelsOf("16"), ["ai:needs-human"]);
    fix(s, 16);
    reply(s, 16);
    await settle(s.orch);
    assert.deepEqual(s.tracker.labelsOf("16"), ["ai:review"]);
  });

  it("停止も state.json も壊れていれば、作り直した停止は abort のみ", T, async () => {
    const s = setup();
    await stopped(s, 17, "loop");
    writeFileSync(join(dirOf(s, 17), "stops", "001.json"), "{ broken");
    writeFileSync(join(dirOf(s, 17), "state.json"), "{ broken");
    await settle(s.orch);
    assert.deepEqual(lastStop(s, 17).allowedActions, ["abort"]);
    reply(s, 17, { action: "abort" });
    await settle(s.orch);
    assert.deepEqual(closings(s, 17), ["superseded", "aborted"]);
    assert.deepEqual(s.tracker.labelsOf("17"), []);
    assert.equal(readFileSync(join(dirOf(s, 17), "state.json"), "utf8"), "{ broken");
  });

  it("ai:ready の仕切り直しは未解決の停止を restarted で閉じ、後から届いた回答は却下する", T, async () => {
    const s = setup();
    await stopped(s, 18, "loop");
    fix(s, 18);
    s.tracker.humanLabels("18", "ai:ready");
    await settle(s.orch);
    assert.deepEqual(closings(s, 18), ["restarted"]);
    assert.deepEqual(s.tracker.labelsOf("18"), ["ai:review"]);
    const late = reply(s, 18);
    await settle(s.orch);
    assert.match(receiptOf(s, 18, late)!.reason!, /restarted/);
    assert.equal(attemptsOf(s, 18), 2);
  });

  it("instructions は自動再試行でも渡し、次の停止で消す", T, async () => {
    const s = setup();
    await stopped(s, 19, "cancelled");
    rmSync(join(dirOf(s, 19), "out", "attempt.txt")); // [flaky] は 1 回目だけ失敗する
    s.tracker.issues.get("19")!.title = "[flaky]";
    reply(s, 19, { instructions: "指示A" });
    await settle(s.orch);
    assert.equal(attemptsOf(s, 19), 2);
    assert.equal(requestOf(s, 19).instructions, "指示A");

    await stopped(s, 20, "cancelled");
    reply(s, 20, { instructions: "指示B" }); // もう一度止まる
    await settle(s.orch);
    assert.deepEqual(closings(s, 20), ["resumed", null]);
    assert.equal(stateOf(s, 20).instructions, undefined);
    fix(s, 20);
    reply(s, 20);
    await settle(s.orch);
    assert.equal(requestOf(s, 20).instructions, undefined);
  });

  it("閉じた issue への resume は未処理のまま残し、abort は適用する", T, async () => {
    const s = setup();
    await stopped(s, 21, "loop");
    s.tracker.issues.get("21")!.state = "closed";
    const id = reply(s, 21);
    await settle(s.orch);
    assert.equal(receiptOf(s, 21, id), null);
    assert.equal(attemptsOf(s, 21), 1);
    const abort = reply(s, 21, { action: "abort" });
    await settle(s.orch);
    assert.match(receiptOf(s, 21, id)!.reason!, /置き換え済み/);
    assert.equal(receiptOf(s, 21, abort)!.result, "accepted");
  });

  it("resume は同時実行数に空きが出るまで待ち、abort は待たない", T, async () => {
    const s = setup({ concurrency: 1 });
    await stopped(s, 22, "loop");
    await stopped(s, 23, "loop");
    s.tracker.add({ number: 24, title: "[stall]", body, labels: ["ai:ready"] });
    await s.orch.tick();
    fix(s, 22);
    const resume = reply(s, 22);
    const abort = reply(s, 23, { action: "abort" });
    await s.orch.tick();
    assert.equal(receiptOf(s, 22, resume), null);
    assert.equal(receiptOf(s, 23, abort)!.result, "accepted");
    s.orch.shutdown();
    await settle(s.orch);
    assert.equal(receiptOf(s, 22, resume)!.result, "accepted");
  });

  it("形式が不正な回答と、停止が無い run への回答も、理由を付けて 1 回だけ却下する", T, async () => {
    const s = setup();
    await stopped(s, 25, "blocked");
    const id = reply(s, 25);
    writeFileSync(join(dirOf(s, 25), "replies", `${id}.json`), "{ broken");
    await settle(s.orch);
    assert.match(receiptOf(s, 25, id)!.reason!, /形式が不正/);
    writeReply(join(s.config.runsRoot, "issue-26"), { runId: "issue-26", createdAt: new Date().toISOString(), stopId: "001", action: "abort", repliedBy: "x" });
    await settle(s.orch);
    await settle(restart(s));
    assert.match(receiptOf(s, 26, "001")!.reason!, /停止 001 はありません/);
    assert.equal(eventsOf(s, 25).filter((e) => e.type === "reply_rejected").length, 1);
  });
});
