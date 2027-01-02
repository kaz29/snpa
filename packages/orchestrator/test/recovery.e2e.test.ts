import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { readStatus, writeClosed } from "@snpa/common";
import { createLogView } from "../src/log-view.js";
import { GitTimeoutError } from "../src/orchestrator/git.js";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import { saveState } from "../src/orchestrator/state.js";
import { T, attemptsOf, body, clock, closings, completionOf, dirOf, lastStop, reply, requestOf, settle, setup, sleep, stateOf, switchScenario, type Setup } from "./helpers.js";

/** 実行中に落ちた想定にする。直前の停止は、仕切り直しで解決済みにする */
type LogEntry = Parameters<ReturnType<typeof createLogView>>[0];

function crashedWhileRunning(s: Setup, n: number) {
  const { stopId } = lastStop(s, n);
  writeClosed(dirOf(s, n), { stopId, closedAt: new Date().toISOString(), reason: "restarted" });
  saveState(s.config.runsRoot, { ...stateOf(s, n), status: "running", lastClosed: { stopId, reason: "restarted" } });
  switchScenario(s, n, "[ok]");
  s.tracker.issues.get(String(n))!.labels = ["ai:running"];
}

describe("e2e: 失敗と再起動からの復旧", () => {
  it("blocked の停止を記録できなければ needs-human にし、ready の付け直しで続けられる", T, async () => {
    const s = setup();
    s.tracker.add({ number: 90, title: "[blocked]", body, labels: ["ai:ready"] });
    await s.orch.tick();
    const stops = join(dirOf(s, 90), "stops");
    writeFileSync(stops, "ディレクトリではない"); // 書き込めない状態
    await settle(s.orch);
    assert.deepEqual([s.tracker.labelsOf("90"), stateOf(s, 90).status], [["ai:needs-human"], "done"]);

    rmSync(stops);
    s.tracker.humanLabels("90", "ai:ready");
    await settle(s.orch);
    assert.deepEqual([s.tracker.labelsOf("90"), lastStop(s, 90).kind], [["ai:blocked"], "blocked"]);
  });

  /** prepareWorkspace を count 回だけ失敗させ、呼ばれた回数を数える */
  function failPrepare(s: Setup, count: number, error = new Error("一時的な通信の失敗")) {
    const original = s.git.prepareWorkspace.bind(s.git);
    const calls = { n: 0 };
    s.git.prepareWorkspace = async (o) => {
      if (calls.n++ < count) throw error;
      return original(o);
    };
    return calls;
  }

  it("ワークスペースの準備の失敗は、間隔を空けてやり直す。その間も、ほかの issue に着手する", T, async () => {
    const c = clock();
    const s = setup({ retryBackoffMs: 60_000, maxRetries: 2 }, { now: c.now });
    const calls = failPrepare(s, 1);
    s.tracker.add({ number: 91, title: "[ok]", body, labels: ["ai:ready"] });
    await s.orch.tick();
    await s.orch.tick();
    assert.deepEqual([calls.n, s.tracker.labelsOf("91"), s.orch.pendingRetries], [1, ["ai:ready"], 1], "時刻が来るまで試さない");
    s.tracker.add({ number: 92, title: "[ok]", body, labels: ["ai:ready"] });
    await s.orch.tick();
    assert.equal(calls.n, 2);
    c.ms += 60_000;
    await settle(s.orch);
    assert.deepEqual([s.tracker.labelsOf("91"), s.tracker.labelsOf("92")], [["ai:review"], ["ai:review"]]);
  });

  it("ワークスペースの準備に失敗し続けるか、git が時間切れなら needs-human にする", T, async () => {
    const s = setup({ maxRetries: 2 });
    const calls = failPrepare(s, 3);
    s.tracker.add({ number: 93, title: "[ok]", body, labels: ["ai:ready"] });
    await settle(s.orch);
    assert.deepEqual([calls.n, s.tracker.labelsOf("93"), s.orch.pendingRetries], [3, ["ai:needs-human"], 0]);
    assert.match(lastStop(s, 93).message, /準備に失敗しました（3 回試しました）: 一時的な通信の失敗/);

    const t = setup({ maxRetries: 2 });
    const once = failPrepare(t, 1, new GitTimeoutError("git clone が 600 秒以内に終わりませんでした"));
    t.tracker.add({ number: 94, title: "[ok]", body, labels: ["ai:ready"] });
    await settle(t.orch);
    assert.deepEqual([once.n, t.tracker.labelsOf("94")], [1, ["ai:needs-human"]], "待つ間ほかの run も止まるので、繰り返さない");
  });

  it("準備のやり直しを待つ間に ready を外したら、忘れる", T, async () => {
    const s = setup({ retryBackoffMs: 60_000 });
    failPrepare(s, 1);
    s.tracker.add({ number: 95, title: "[ok]", body, labels: ["ai:ready"] });
    await s.orch.tick();
    s.tracker.issues.get("95")!.labels = [];
    await s.orch.tick();
    assert.equal(s.orch.pendingRetries, 0);
  });

  /** needs-human になった run が、再起動しても動かず、ready の付け直しで再開することを確かめる */
  async function assertParkedUntilReady(s: Setup, n: number) {
    const id = String(n);
    assert.deepEqual(s.tracker.labelsOf(id), ["ai:needs-human"]);
    assert.equal(stateOf(s, n).status, "waiting_human");
    const comments = s.tracker.comments.get(id)!.length;

    const orch2 = s.make();
    orch2.recover();
    assert.equal(orch2.pendingRetries, 0, "再起動しても再開対象にならない");
    await settle(orch2);
    assert.deepEqual(s.tracker.labelsOf(id), ["ai:needs-human"]);
    assert.equal(s.tracker.comments.get(id)!.length, comments);

    switchScenario(s, n, "[ok]"); // 人が対応した想定
    s.tracker.humanLabels(id, "ai:ready");
    await settle(orch2);
    assert.deepEqual(s.tracker.labelsOf(id), ["ai:review"]);
  }

  it("着手した後に題名を書き換えられても、着手したときの題名で再開する（#115）", T, async () => {
    const s = setup();
    s.tracker.add({ number: 90, title: "[flaky] 元の題名", body, labels: ["ai:ready"] });
    await s.orch.tick();
    s.tracker.issues.get("90")!.title = "[fatal] 書き換えた題名";
    await settle(s.orch);
    assert.equal(attemptsOf(s, 90), 2, "1 回目は失敗し、再試行で成功する");
    assert.equal(requestOf(s, 90).issue.title, "[flaky] 元の題名");
    assert.deepEqual(s.tracker.labelsOf("90"), ["ai:review"]);

    s.tracker.issues.get("90")!.title = "[ok] 新しい題名";
    s.tracker.humanLabels("90", "ai:ready");
    await settle(s.orch);
    assert.equal(requestOf(s, 90).issue.title, "[ok] 新しい題名", "人が ready を付け直したら読み直す");
  });

  it("題名の無い以前の版の state は、次の起動の題名で固定する（#115）", T, async () => {
    const s = setup();
    s.tracker.add({ number: 91, title: "[ok]", body, labels: ["ai:ready"] });
    await settle(s.orch);
    const { issueTitle: _, ...old } = stateOf(s, 91);
    saveState(s.config.runsRoot, { ...old, status: "running" });
    rmSync(join(dirOf(s, 91), "out", "status.json")); // 実行中に落ちたので、前の回の status.json は退避されている
    Object.assign(s.tracker.issues.get("91")!, { title: "[ok] 今の題名", labels: ["ai:running"] });
    const orch2 = s.make();
    orch2.recover();
    await settle(orch2);
    assert.equal(requestOf(s, 91).issue.title, "[ok] 今の題名");
    assert.equal(stateOf(s, 91).issueTitle, "[ok] 今の題名");
  });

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

  /** 実行中の run が終わり、その結果を 1 回処理するまで tick を回す */
  async function untilExitHandled(s: Setup) {
    while (s.orch.runningCount > 0) {
      await s.orch.tick();
      await sleep(20);
    }
  }

  for (const [name, n, labelFails, commentFails] of [
    ["コメント", 70, 0, 1],
    ["ラベル", 71, 1, 0],
    ["ラベルとコメント", 72, 1, 1],
  ] as const) {
    for (const restart of [false, true]) {
      it(`完了時の${name}の更新に失敗したら、${restart ? "再起動後" : "次の tick"}に 1 回だけ伝え直す（#33）`, T, async () => {
        const s = setup();
        const id = String(n);
        s.tracker.add({ number: n, title: "[ok]", body, labels: ["ai:ready"] });
        await s.orch.tick();
        s.tracker.failNext("setLabels", labelFails);
        s.tracker.failNext("addComment", commentFails);
        await untilExitHandled(s);
        assert.deepEqual(s.tracker.labelsOf(id), [labelFails ? "ai:running" : "ai:review"]);
        assert.equal(s.tracker.comments.get(id)?.length ?? 0, commentFails ? 0 : 1, "片方が失敗しても、もう片方は伝える");
        const st = stateOf(s, n);
        assert.deepEqual([st.status, !!st.pendingLabel, !!completionOf(s, n)?.comment], ["done", !!labelFails, !!commentFails]);

        const orch = restart ? s.make() : s.orch;
        if (restart) orch.recover();
        await settle(orch);
        assert.deepEqual(s.tracker.labelsOf(id), ["ai:review"]);
        assert.equal(s.tracker.comments.get(id)!.length, 1);
        assert.match(s.tracker.lastComment(id)!.body, /PRを作成しました/);
        assert.deepEqual([stateOf(s, n).pendingLabel, completionOf(s, n)?.comment], [undefined, undefined]);
        assert.equal(attemptsOf(s, n), 1);
      });
    }
  }

  it("終了結果を state に保存できなくても、他の run を止めず、保存できるようになったら処理する（#33）", T, async () => {
    const s = setup();
    for (const n of [73, 74]) s.tracker.add({ number: n, title: "[ok]", body, labels: ["ai:ready"] });
    await s.orch.tick();
    const obstacle = join(dirOf(s, 73), "state.json.tmp"); // 保存に使う一時ファイルの場所をふさぐ
    mkdirSync(obstacle);
    const deadline = Date.now() + 60_000;
    while (!s.tracker.labelsOf("74").includes("ai:review") || readStatus(join(dirOf(s, 73), "out"))?.state !== "succeeded") {
      assert.ok(Date.now() < deadline, "他の run が処理されない");
      await s.orch.tick();
      await sleep(20);
    }
    for (let i = 0; i < 3; i++) await s.orch.tick();
    assert.equal(stateOf(s, 73).status, "running");
    assert.equal(s.orch.runningCount, 1, "処理が済むまで起動し直さない");

    rmdirSync(obstacle);
    await settle(s.orch);
    assert.deepEqual(s.tracker.labelsOf("73"), ["ai:review"]);
    assert.equal(s.tracker.comments.get("73")!.length, 1);
    assert.equal(attemptsOf(s, 73), 1);
  });

  it("停止が未解決なら、state が running のまま残っていても再開せず、waiting_human に直す（K3）", T, async () => {
    const s = setup();
    s.tracker.add({ number: 35, title: "[cancelled]", body, labels: ["ai:ready"] });
    await settle(s.orch);
    const state = stateOf(s, 35);
    saveState(s.config.runsRoot, { ...state, status: "running" });
    const orch2 = s.make();
    orch2.recover();
    await settle(orch2);
    await assertParkedUntilReady(s, 35);
  });

  it("再試行を待つ間に人が needs-human を付けたら、再開せずに停止を作る", T, async () => {
    const c = clock();
    const s = setup({}, { now: c.now });
    s.tracker.add({ number: 60, title: "[flaky]", body, labels: ["ai:ready"] });
    await untilRetryWait(s, 60);
    s.tracker.issues.get("60")!.labels = ["ai:needs-human"];
    c.ms += 10;
    await settle(s.orch);
    assert.deepEqual(closings(s, 60), [null]);
    assert.deepEqual([lastStop(s, 60).kind, lastStop(s, 60).allowedActions], ["needs_human", ["resume", "abort"]]);
    assert.equal(attemptsOf(s, 60), 1);
    reply(s, 60);
    await settle(s.orch);
    assert.deepEqual(s.tracker.labelsOf("60"), ["ai:review"]);
  });

  it("再試行を待つ間に issue が閉じられたら、停止を作らずに終える。開き直して ready を付ければ続けられる", T, async () => {
    const c = clock();
    const s = setup({}, { now: c.now });
    s.tracker.add({ number: 61, title: "[flaky]", body, labels: ["ai:ready"] });
    await untilRetryWait(s, 61);
    const issue = s.tracker.issues.get("61")!;
    issue.state = "closed";
    c.ms += 10;
    await settle(s.orch);
    assert.deepEqual(s.tracker.labelsOf("61"), []);
    assert.deepEqual(closings(s, 61), []);
    assert.deepEqual([stateOf(s, 61).status, attemptsOf(s, 61)], ["done", 1]);
    issue.state = "open";
    s.tracker.humanLabels("61", "ai:ready");
    await settle(s.orch);
    assert.deepEqual(s.tracker.labelsOf("61"), ["ai:review"]);
  });

  /** getIssue を呼んだ回数を数える（失敗も含む） */
  function countGetIssue(s: Setup) {
    const original = s.tracker.getIssue.bind(s.tracker);
    const calls = { n: 0 };
    s.tracker.getIssue = (id) => (calls.n++, original(id));
    return calls;
  }

  /** flaky な issue を 1 回失敗させ、再試行待ちにする */
  async function untilRetryWait(s: Setup, n: number) {
    await s.orch.tick();
    while (stateOf(s, n).status !== "retry_wait") {
      await sleep(20);
      await s.orch.tick();
    }
  }
  for (const [name, fail] of [
    ["syncBranch", (s) => s.git.failSync(1)],
    ["sandbox の起動", (s) => failLaunch(s, 1)],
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

  /** sandbox の起動を、次の count 回だけ失敗させる */
  function failLaunch(s: Setup, count: number) {
    const original = s.runner.start.bind(s.runner);
    let left = count;
    s.runner.start = (request) => {
      if (left-- > 0) throw new Error("spawn failed");
      return original(request);
    };
  }

  const stateText = (s: Setup, n: number) => readFileSync(join(dirOf(s, n), "state.json"), "utf8");

  it("再試行の前に issue を取得できなければ、retries に数えず、retryBackoffMs 後にやり直す。state.json は変えない（#238）", T, async () => {
    const c = clock();
    const s = setup({ maxRetries: 2, retryBackoffMs: 1_000 }, { now: c.now });
    s.tracker.add({ number: 40, title: "[flaky]", body, labels: ["ai:ready"] });
    await untilRetryWait(s, 40);
    const before = stateText(s, 40);
    const gets = countGetIssue(s);

    s.tracker.failNext("getIssue", 5); // maxRetries より多い
    c.ms += 1_000;
    for (let i = 1; i <= 5; i++) {
      await s.orch.tick();
      assert.equal(gets.n, i, "時刻が来たら取得を試す");
      assert.equal(stateText(s, 40), before, "state.json は変えない");
      assert.deepEqual([s.orch.pendingRetries, s.orch.runningCount], [1, 0]);
      c.ms += 999;
      await s.orch.tick();
      assert.equal(gets.n, i, "retryBackoffMs が経つまで試さない");
      c.ms += 1; // 間隔は伸びない
    }
    assert.deepEqual(closings(s, 40), [], "停止にしない");
    assert.deepEqual(s.tracker.labelsOf("40"), ["ai:running"]);

    await settle(s.orch); // つながった
    assert.deepEqual(s.tracker.labelsOf("40"), ["ai:review"]);
    assert.equal(attemptsOf(s, 40), 2, "二重に起動しない");
    assert.equal(stateOf(s, 40).retries, 1, "取得の失敗は数えない");
  });

  it("retries が上限に達した後に issue を取得できなくても、停止にしない（#238）", T, async () => {
    const c = clock();
    const s = setup({ maxRetries: 0, retryBackoffMs: 1_000 }, { now: c.now });
    s.tracker.add({ number: 41, title: "[cancelled]", body, labels: ["ai:ready"] });
    await settle(s.orch);
    crashedWhileRunning(s, 41); // 再起動で拾う run は、retries の上限に関係なく起動する
    s.tracker.failNext("getIssue", 3);
    const orch = s.make();
    orch.recover();
    const before = stateText(s, 41);
    for (let i = 0; i < 3; i++, c.ms += 1_000) await orch.tick();
    assert.equal(stateText(s, 41), before);
    assert.equal(orch.pendingRetries, 1);
    assert.deepEqual(closings(s, 41), ["restarted"], "新しい停止を作らない");

    await settle(orch);
    assert.deepEqual(s.tracker.labelsOf("41"), ["ai:review"]);
    assert.equal(stateOf(s, 41).retries, 0);
  });

  it("issue を取得できない間があっても、その後の git の失敗が続けば停止にする（#238）", T, async () => {
    const c = clock();
    const s = setup({ maxRetries: 2, retryBackoffMs: 1_000 }, { now: c.now });
    s.tracker.add({ number: 42, title: "[flaky]", body, labels: ["ai:ready"] });
    await untilRetryWait(s, 42); // retries = 1
    s.tracker.failNext("getIssue", 3);
    c.ms += 1_000;
    for (let i = 0; i < 3; i++, c.ms += 1_000) await s.orch.tick();

    s.git.failSync(2);
    await s.orch.tick();
    assert.deepEqual([stateOf(s, 42).status, stateOf(s, 42).retries], ["retry_wait", 2]);
    c.ms += 2_000;
    await s.orch.tick();
    assert.equal(stateOf(s, 42).status, "waiting_human");
    assert.match(lastStop(s, 42).message, /sandbox を起動できませんでした（再試行 2回後）: syncBranch failed/);
    assert.deepEqual(s.tracker.labelsOf("42"), ["ai:needs-human"]);
  });

  it("issue を取得できないのでやり直すことを、ログに出す（#238）", T, async () => {
    const c = clock();
    const s = setup({ maxRetries: 2, retryBackoffMs: 1_000 }, { now: c.now });
    s.tracker.add({ number: 43, title: "[flaky]", body, labels: ["ai:ready"] });
    await untilRetryWait(s, 43);
    const logs: LogEntry[] = [];
    const orch = new Orchestrator({
      config: s.config, tracker: s.tracker, proposer: s.proposer, git: s.git, runner: s.runner, now: c.now,
      log: (level, message, meta) => logs.push({ level, message, meta }),
    });
    orch.recover();
    s.tracker.failNext("getIssue", 1);
    c.ms += 1_000;
    await orch.tick();

    const failed = logs.filter((l) => String(l.meta?.error).includes("getIssue failed"));
    assert.deepEqual(failed.map((l) => l.meta?.runId), ["issue-43"]);
    assert.match(createLogView({ color: false })(failed[0]!, c.now())!, /issue-43 .*issue を取得できません.*(やり直|再試行)/);
    assert.ok(!logs.some((l) => l.message.startsWith("run failed to start")), "起動の失敗とは出さない");
    c.ms += 1_000;
    await settle(orch);
  });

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
    for (const n of [42, 43]) crashedWhileRunning(s, n);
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
    for (const n of [36, 37]) s.tracker.add({ number: n, title: "[ok]", body: "spec: ", labels: ["ai:ready"] });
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
    switchScenario(s, n, "[ok]");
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
      for (const n of [50, 51]) crashedWhileRunning(s, n);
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
