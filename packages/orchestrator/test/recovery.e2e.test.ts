import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { saveState } from "../src/orchestrator/state.js";
import { T, attemptsOf, body, clock, lastStop, reply, requestOf, settle, setup, sleep, stateOf, type Setup } from "./helpers.js";

describe("e2e: 失敗と再起動からの復旧", () => {
  /** needs-human になった run が、再起動しても動かず、ready の付け直しで再開することを確かめる */
  async function assertParkedUntilReady(s: Setup, n: number, status = "waiting_human") {
    const id = String(n);
    assert.deepEqual(s.tracker.labelsOf(id), ["ai:needs-human"]);
    assert.equal(stateOf(s, n).status, status);
    const comments = s.tracker.comments.get(id)!.length;

    const orch2 = s.make();
    orch2.recover();
    assert.equal(orch2.pendingRetries, 0, "再起動しても再開対象にならない");
    await settle(orch2);
    assert.deepEqual(s.tracker.labelsOf(id), ["ai:needs-human"]);
    assert.equal(s.tracker.comments.get(id)!.length, comments);

    s.tracker.issues.get(id)!.title = "[ok]"; // 人が対応した想定
    s.tracker.humanLabels(id, "ai:ready");
    await settle(orch2);
    assert.deepEqual(s.tracker.labelsOf(id), ["ai:review"]);
  }

  it("cancelled で needs-human にした run は再起動しても再開しない（K3）", T, async () => {
    const s = setup();
    s.tracker.add({ number: 30, title: "[cancelled]", body, labels: ["ai:ready"] });
    await settle(s.orch);
    assert.match(lastStop(s, 30).message, /中断/);
    await assertParkedUntilReady(s, 30);
  });

  it("ブロッカーの内容が空で needs-human にした run は再起動しても再開しない（K3）", T, async () => {
    const s = setup();
    s.tracker.add({ number: 31, title: "[blocked_empty]", body, labels: ["ai:ready"] });
    await settle(s.orch);
    assert.match(lastStop(s, 31).message, /ブロッカーの内容がありません/);
    await assertParkedUntilReady(s, 31);
  });

  it("needs-human のラベル変更に失敗しても state は waiting_human になり、再起動後に反映する（K3）", T, async () => {
    const s = setup();
    s.tracker.add({ number: 34, title: "[cancelled]", body, labels: ["ai:ready"] });
    await s.orch.tick();
    s.tracker.failNext("setLabels", 1);
    while (s.orch.runningCount > 0) {
      await s.orch.tick();
      await sleep(20);
    }
    assert.deepEqual(s.tracker.labelsOf("34"), ["ai:running"]); // 伝えられていない
    assert.equal(stateOf(s, 34).status, "waiting_human");
    assert.equal(stateOf(s, 34).pendingLabel?.label, "ai:needs-human");

    const orch2 = s.make();
    orch2.recover();
    assert.equal(orch2.pendingRetries, 0);
    await settle(orch2);
    assert.match(lastStop(s, 34).message, /中断/);
    await assertParkedUntilReady(s, 34);
  });

  it("state が running のまま残っていても、needs-human の issue は再開しない（K3）", T, async () => {
    const s = setup();
    s.tracker.add({ number: 35, title: "[cancelled]", body, labels: ["ai:ready"] });
    await settle(s.orch);
    const state = stateOf(s, 35);
    saveState(s.config.runsRoot, { ...state, status: "running" }); // 修正前の版が残した state の想定
    const orch2 = s.make();
    orch2.recover();
    await settle(orch2);
    await assertParkedUntilReady(s, 35, "done");
  });

  /** flaky な issue を 1 回失敗させ、再試行待ちにする */
  async function untilRetryWait(s: Setup, n: number) {
    await s.orch.tick();
    while (stateOf(s, n).status !== "retry_wait") {
      await sleep(20);
      await s.orch.tick();
    }
  }
  for (const [name, fail] of [
    ["getIssue", (s) => s.tracker.failNext("getIssue", 1)],
    ["syncBranch", (s) => s.git.failSync(1)],
  ] as [string, (s: Setup) => void][]) {
    it(`再試行の起動が一時的に失敗（${name}）したら、バックオフして再試行する（#9）`, T, async () => {
      const c = clock();
      const s = setup({ maxRetries: 2, retryBackoffMs: 1_000 }, { now: c.now });
      s.tracker.add({ number: 40, title: "[flaky]", body, labels: ["ai:ready"] });
      await untilRetryWait(s, 40);

      fail(s);
      c.ms += 1_000;
      await s.orch.tick();
      const st = stateOf(s, 40);
      assert.equal(st.status, "retry_wait");
      assert.equal(st.retries, 2, "起動の失敗も再試行に数える");
      assert.equal(Date.parse(st.retryAt!) - c.ms, 2_000, "retryBackoffMs × 2^(retries-1)");
      assert.equal(s.orch.pendingRetries, 1);

      c.ms += 1_999;
      await s.orch.tick();
      assert.equal(s.orch.runningCount, 0, "時刻が来るまで起動しない");
      c.ms += 1;
      await settle(s.orch);
      assert.deepEqual(s.tracker.labelsOf("40"), ["ai:review"]);
      assert.equal(attemptsOf(s, 40), 2, "二重に起動しない");
    });
  }

  it("再試行の起動失敗が上限に達したら needs-human に回す（#9）", T, async () => {
    const c = clock();
    const s = setup({}, { now: c.now });
    s.tracker.add({ number: 41, title: "[flaky]", body, labels: ["ai:ready"] });
    await untilRetryWait(s, 41); // retries = 1 = maxRetries
    s.git.failSync(1);
    c.ms += 10;
    await settle(s.orch);
    assert.match(lastStop(s, 41).message, /sandbox を起動できませんでした（再試行 1回後）: syncBranch failed/);
    await assertParkedUntilReady(s, 41);
  });

  it("recover した run の起動失敗も再試行し、上限で needs-human に回す（#9）", T, async () => {
    const s = setup();
    for (const n of [42, 43]) s.tracker.add({ number: n, title: "[cancelled]", body, labels: ["ai:ready"] });
    await settle(s.orch);
    for (const n of [42, 43]) {
      const st = stateOf(s, n);
      saveState(s.config.runsRoot, { ...st, status: "running" }); // 実行中に落ちた想定
      const issue = s.tracker.issues.get(String(n))!;
      issue.title = "[ok]";
      issue.labels = ["ai:running"];
    }
    s.git.failSync(2, "issue-42");
    const orch2 = s.make();
    orch2.recover();
    await settle(orch2);
    assert.deepEqual(s.tracker.labelsOf("43"), ["ai:review"], "他の run は進む");
    await assertParkedUntilReady(s, 42);
  });

  it("上限到達時の needs-human 自体が失敗しても、他の run を止めず、後で反映する（#9）", T, async () => {
    const c = clock();
    const s = setup({}, { now: c.now });
    // 再試行は待ちに入った順に処理される。同時に動かすと終わる順が決まらないので、44 が待ちに入ってから 45 を始める
    for (const n of [44, 45]) {
      s.tracker.add({ number: n, title: "[flaky]", body, labels: ["ai:ready"] });
      await untilRetryWait(s, n);
    }
    // 44 が先に処理される。起動もラベル変更も失敗させる
    s.git.failSync(1, "issue-44");
    s.tracker.failNext("setLabels", 1);
    c.ms += 10;
    await s.orch.tick();
    assert.equal(stateOf(s, 44).status, "waiting_human");
    assert.deepEqual(s.tracker.labelsOf("44"), ["ai:running"]); // まだ伝えられていない
    assert.equal(s.orch.runningCount, 1, "45 は起動している");
    await settle(s.orch);
    assert.deepEqual(s.tracker.labelsOf("45"), ["ai:review"]);
    await assertParkedUntilReady(s, 44);
  });

  it("事前点検の needs-human は、state が無くても壊れていても動く（K3）", T, async () => {
    const s = setup();
    mkdirSync(join(s.config.runsRoot, "issue-37"), { recursive: true });
    writeFileSync(join(s.config.runsRoot, "issue-37", "state.json"), "{ broken");
    for (const n of [36, 37]) s.tracker.add({ number: n, title: "[ok]", body: "説明だけ", labels: ["ai:ready"] });
    await settle(s.orch);
    for (const id of ["36", "37"]) {
      assert.deepEqual(s.tracker.labelsOf(id), ["ai:needs-human"]);
      assert.equal(s.tracker.comments.get(id)!.length, 1);
    }
  });

  /* ---------------- 壊れた state.json（#34） ---------------- */

  const statePath = (s: Setup, n: number) => join(s.config.runsRoot, `issue-${n}`, "state.json");
  /** state.json を壊す。元の内容と壊した後の内容を返す */
  const corruptions: [string, (text: string) => string][] = [
    ["JSON の破損", (t) => t.slice(0, t.length / 2)],
    ["スキーマ不一致", (t) => JSON.stringify({ ...JSON.parse(t), status: "unknown_status" })],
  ];
  function breakState(s: Setup, n: number, corrupt = corruptions[0]![1]) {
    const original = readFileSync(statePath(s, n), "utf8");
    const broken = corrupt(original);
    writeFileSync(statePath(s, n), broken);
    return { original, broken };
  }
  const commentCount = (s: Setup, n: number) => s.tracker.comments.get(String(n))?.length ?? 0;
  /** 読めない state で needs-human になり、ファイルが上書きされず、修復して ready を付ければ resume することを確かめる */
  async function assertBrokenThenRepaired(s: Setup, n: number, f: { original: string; broken: string }) {
    const id = String(n);
    assert.deepEqual(s.tracker.labelsOf(id), ["ai:needs-human"]);
    assert.ok(lastStop(s, n).message.includes(statePath(s, n)), "ファイルの場所を伝える");
    assert.deepEqual(lastStop(s, n).allowedActions, ["abort"]);
    assert.equal(readFileSync(statePath(s, n), "utf8"), f.broken, "壊れたファイルを上書きしない");

    const comments = commentCount(s, n);
    const orch = s.make();
    orch.recover();
    await settle(orch);
    assert.equal(commentCount(s, n), comments, "再起動しても同じコメントを付けない");

    writeFileSync(statePath(s, n), f.original); // 人が修復した想定
    s.tracker.issues.get(id)!.title = "[ok]";
    s.tracker.humanLabels(id, "ai:ready");
    await settle(orch);
    assert.deepEqual(s.tracker.labelsOf(id), ["ai:review"]);
    assert.equal(requestOf(s, n).mode, "resume");
  }

  for (const [name, corrupt] of corruptions) {
    it(`起動時に読めない state があっても、他の run は復旧し、対象だけ needs-human に回す（#34: ${name}）`, T, async () => {
      const s = setup();
      for (const n of [50, 51]) s.tracker.add({ number: n, title: "[cancelled]", body, labels: ["ai:ready"] });
      await settle(s.orch);
      for (const n of [50, 51]) {
        saveState(s.config.runsRoot, { ...stateOf(s, n), status: "running" }); // 実行中に落ちた想定
        const issue = s.tracker.issues.get(String(n))!;
        issue.title = "[ok]";
        issue.labels = ["ai:running"];
      }
      const f = breakState(s, 50, corrupt);
      s.tracker.failNext("getIssue", 1); // 最初の確認に失敗しても、次の tick でやり直す
      const orch2 = s.make();
      orch2.recover();
      await orch2.tick();
      assert.deepEqual(s.tracker.labelsOf("50"), ["ai:running"]);
      await settle(orch2);
      assert.deepEqual(s.tracker.labelsOf("51"), ["ai:review"], "他の run は進む");
      await assertBrokenThenRepaired(s, 50, f);
    });

    it(`ready の issue の state が読めなければ、新規扱いにせず needs-human に回す（#34: ${name}）`, T, async () => {
      const s = setup();
      s.tracker.add({ number: 52, title: "[cancelled]", body, labels: ["ai:ready"] });
      await settle(s.orch);
      const f = breakState(s, 52, corrupt);
      const comments = commentCount(s, 52);
      s.tracker.humanLabels("52", "ai:ready");
      await settle(s.orch);
      assert.equal(commentCount(s, 52), comments + 1);
      await assertBrokenThenRepaired(s, 52, f);
    });
  }

  it("完了済み・閉じた issue の state が壊れていても、通知しない（#34）", T, async () => {
    const s = setup();
    for (const n of [53, 54]) s.tracker.add({ number: n, title: "[ok]", body, labels: ["ai:ready"] });
    await settle(s.orch);
    Object.assign(s.tracker.issues.get("54")!, { state: "closed", labels: ["ai:running"] });
    for (const n of [53, 54]) breakState(s, n);
    mkdirSync(join(s.config.runsRoot, "manual-run"));
    writeFileSync(join(s.config.runsRoot, "manual-run", "state.json"), "{ broken"); // issue を特定できない
    const orch2 = s.make();
    orch2.recover();
    await settle(orch2);
    assert.deepEqual(s.tracker.labelsOf("53"), ["ai:review"]);
    assert.deepEqual(s.tracker.labelsOf("54"), ["ai:running"]);
    for (const n of [53, 54]) assert.equal(commentCount(s, n), 1, "完了コメントだけ");
  });

  it("実行中に state が壊れたら、終了結果を添えて needs-human に回す（#34）", T, async () => {
    const s = setup();
    s.tracker.add({ number: 55, title: "[ok]", body, labels: ["ai:ready"] });
    await s.orch.tick();
    const f = breakState(s, 55);
    await settle(s.orch);
    assert.match(lastStop(s, 55).message, /succeeded.*https:\/\/example\.test\/pull\/55/);
    await assertBrokenThenRepaired(s, 55, f);
  });

  it("再試行待ちの間に state が壊れたら、やり直し続けず needs-human に回す（#34）", T, async () => {
    const c = clock();
    const s = setup({}, { now: c.now });
    s.tracker.add({ number: 56, title: "[flaky]", body, labels: ["ai:ready"] });
    await untilRetryWait(s, 56);
    const f = breakState(s, 56);
    c.ms += 10;
    await s.orch.tick();
    assert.equal(s.orch.pendingRetries, 0);
    await assertBrokenThenRepaired(s, 56, f);
  });

  it("回答された run の state が壊れていても、他の回答は適用する（#34）", T, async () => {
    const s = setup();
    for (const n of [57, 58]) s.tracker.add({ number: n, title: "[blocked]", body, labels: ["ai:ready"] });
    await settle(s.orch);
    const f = breakState(s, 57);
    for (const n of [57, 58]) reply(s, n);
    await settle(s.orch);
    assert.deepEqual(s.tracker.labelsOf("58"), ["ai:review"]);
    await assertBrokenThenRepaired(s, 57, f);
  });
});
