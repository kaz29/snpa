import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, rmSync, rmdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { readStops, writeReceipt } from "@snpa/common";
import { saveState } from "../src/orchestrator/state.js";
import { T, attemptsOf, body, clock, closings, dirOf, lastStop, receiptOf, reply, settle, setup, sleep, stateOf, switchScenario, type Setup } from "./helpers.js";

/* 拾われない run と、sandbox の二重の起動を無くす（docs/specs/issue-246.md） */

/** 停止で終わった run を 1 件用意する */
async function stoppedRun(s: Setup, n: number) {
  s.tracker.add({ number: n, title: "[cancelled]", body, labels: ["ai:ready"] });
  await settle(s.orch);
  assert.equal(attemptsOf(s, n), 1);
}

describe("起動時の復旧の途中で書き込みに失敗した run", { concurrency: 3 }, () => {
  /**
   * 回答を受け付けて再開した直後に落ちた run を作り、停止を解決した記録を書けないようにする。
   * 復旧は、その書き込みで失敗する。戻り値を呼ぶと、書けるようになる。
   */
  async function unwritableClosing(s: Setup, n: number, over: { status: "running" | "retry_wait" | "done"; retryAt?: string; needsClean?: boolean }) {
    await stoppedRun(s, n);
    const { stopId } = lastStop(s, n);
    const replyId = reply(s, n);
    writeReceipt(dirOf(s, n), { replyId, stopId, processedAt: new Date().toISOString(), result: "accepted" });
    saveState(s.config.runsRoot, { ...stateOf(s, n), ...over, lastClosed: { stopId, reason: "resumed", replyId } });
    switchScenario(s, n, "[ok]");
    s.tracker.issues.get(String(n))!.labels = ["ai:running"];
    const stops = join(dirOf(s, n), "stops");
    chmodSync(stops, 0o555);
    return () => chmodSync(stops, 0o755);
  }

  it("書けない間は起動せず、書けるようになれば、再起動しなくても tick でやり直して run が進む", T, async () => {
    const s = setup();
    const restore = await unwritableClosing(s, 1, { status: "running" });
    try {
      const orch = s.make();
      orch.recover();
      for (let i = 0; i < 3; i++) await orch.tick(); // やり直しも続けて失敗する
      assert.equal(orch.runningCount, 0);
      assert.equal(attemptsOf(s, 1), 1);
      assert.deepEqual(s.tracker.labelsOf("1"), ["ai:running"]);

      s.tracker.add({ number: 2, title: "[ok]", body, labels: ["ai:ready"] });
      await settle(orch);
      assert.deepEqual(s.tracker.labelsOf("2"), ["ai:review"], "他の run は進む");

      restore();
      await orch.tick();
      await settle(orch);
      assert.deepEqual(s.tracker.labelsOf("1"), ["ai:review"]);
      assert.deepEqual(closings(s, 1), ["resumed"]);
      for (let i = 0; i < 3; i++) await orch.tick();
      assert.equal(orch.runningCount, 0, "復旧できた後は、やり直さない");
      assert.equal(attemptsOf(s, 1), 2);
    } finally {
      restore();
    }
  });

  it("再試行待ちの run は、復旧をやり直した後も、再試行の時刻まで起動しない", T, async () => {
    const c = clock();
    const s = setup({}, { now: c.now });
    const restore = await unwritableClosing(s, 1, { status: "retry_wait", retryAt: new Date(c.ms + 60_000).toISOString() });
    try {
      const orch = s.make();
      orch.recover();
      await orch.tick();
      restore();
      for (let i = 0; i < 3; i++) await orch.tick();
      assert.deepEqual([orch.runningCount, orch.pendingRetries, attemptsOf(s, 1)], [0, 1, 1]);

      c.ms += 60_000;
      await settle(orch);
      assert.deepEqual(s.tracker.labelsOf("1"), ["ai:review"]);
      assert.equal(attemptsOf(s, 1), 2);
    } finally {
      restore();
    }
  });

  it("停止の記録を state.json に続けられなければ、tick でやり直して停止にする", T, async () => {
    const s = setup();
    await stoppedRun(s, 1);
    const { stopId } = lastStop(s, 1);
    // 停止を書いた後、state に記録する前に落ちた想定
    saveState(s.config.runsRoot, { ...stateOf(s, 1), status: "running", currentStopId: undefined });
    s.tracker.issues.get("1")!.labels = ["ai:running"];
    const obstacle = join(dirOf(s, 1), "state.json.tmp"); // 保存に使う一時ファイルの場所をふさぐ
    mkdirSync(obstacle);

    const orch = s.make();
    orch.recover();
    for (let i = 0; i < 3; i++) await orch.tick();
    assert.equal(stateOf(s, 1).status, "running");

    rmdirSync(obstacle);
    await orch.tick();
    await settle(orch);
    assert.deepEqual([stateOf(s, 1).status, stateOf(s, 1).currentStopId], ["waiting_human", stopId]);
    assert.deepEqual(s.tracker.labelsOf("1"), ["ai:needs-human"]);
    assert.equal(readStops(dirOf(s, 1)).length, 1, "停止は増えない");
    assert.equal(attemptsOf(s, 1), 1, "回答を待つので起動しない");
  });

  it("やり直しを繰り返しても、投稿したコメントと反映したラベルを繰り返さない", T, async () => {
    const s = setup();
    const restore = await unwritableClosing(s, 1, { status: "running" });
    const since = new Date().toISOString();
    saveState(s.config.runsRoot, { ...stateOf(s, 1), completion: { id: "c1", since, comment: "前の完了" }, pendingLabel: { label: "ai:running", since } });
    const obstacle = join(dirOf(s, 1), "state.json.tmp"); // 済んだことを state.json に記録できない
    mkdirSync(obstacle);
    let labeled = 0;
    const setLabels = s.tracker.setLabels.bind(s.tracker);
    s.tracker.setLabels = (...args) => {
      labeled++;
      return setLabels(...args);
    };
    try {
      const orch = s.make();
      orch.recover();
      for (let i = 0; i < 3; i++) await orch.tick();
      assert.equal(s.tracker.comments.get("1")!.filter((c) => c.body === "前の完了").length, 1);
      assert.equal(labeled, 1);

      rmdirSync(obstacle);
      restore();
      await settle(orch);
      assert.deepEqual(s.tracker.labelsOf("1"), ["ai:review"]);
      assert.equal(s.tracker.comments.get("1")!.filter((c) => c.body === "前の完了").length, 1);
    } finally {
      restore();
    }
  });

  it("復旧が済むまで、ai:ready を付け直しても着手しない", T, async () => {
    const s = setup();
    const restore = await unwritableClosing(s, 1, { status: "done" });
    try {
      const orch = s.make();
      orch.recover();
      s.tracker.issues.get("1")!.labels = [];
      s.tracker.humanLabels("1", "ai:ready");
      for (let i = 0; i < 3; i++) await orch.tick();
      assert.deepEqual([orch.runningCount, attemptsOf(s, 1)], [0, 1]);
      assert.deepEqual(s.tracker.labelsOf("1"), ["ai:ready"]);

      restore();
      await settle(orch);
      assert.deepEqual(s.tracker.labelsOf("1"), ["ai:review"]);
      assert.equal(attemptsOf(s, 1), 2);
    } finally {
      restore();
    }
  });

  it("復旧が済むまで、届いている回答を仕様に反映しない", T, async () => {
    const s = setup();
    s.tracker.add({ number: 1, title: "[blocked]", body, labels: ["ai:ready"] });
    await settle(s.orch);
    // 停止を書いた後、state に記録する前に落ちた想定
    saveState(s.config.runsRoot, { ...stateOf(s, 1), status: "running", currentStopId: undefined });
    const replyId = reply(s, 1);
    const obstacle = join(dirOf(s, 1), "state.json.tmp");
    mkdirSync(obstacle);
    const before = s.remoteLog("ai/issue-1");

    const orch = s.make();
    orch.recover();
    for (let i = 0; i < 3; i++) await orch.tick();
    assert.equal(s.remoteLog("ai/issue-1"), before);
    assert.equal(receiptOf(s, 1, replyId), null);

    rmdirSync(obstacle);
    await settle(orch);
    assert.equal(receiptOf(s, 1, replyId)?.result, "accepted");
    assert.deepEqual(s.tracker.labelsOf("1"), ["ai:review"]);
  });

  for (const { what, needsClean } of [
    { what: "volume を片付けない", needsClean: true },
    { what: "保持期間を過ぎたファイルを消さない", needsClean: false },
  ]) {
    it(`復旧が済むまで、閉じた issue の${what}`, T, async () => {
      const c = clock();
      const s = setup({ sandbox: { cleanIntervalMs: 60_000 }, runsRetentionDays: 1 }, { now: c.now });
      const restore = await unwritableClosing(s, 1, { status: "done", needsClean });
      const done = () => (needsClean ? existsSync(join(dirOf(s, 1), "clean.log")) : !existsSync(dirOf(s, 1)));
      try {
        const orch = s.make();
        orch.recover();
        s.tracker.close("1");
        c.ms += needsClean ? 60_000 : 2 * 24 * 60 * 60_000;
        for (let i = 0; i < 3; i++) {
          await orch.tick();
          c.ms += 60_000;
        }
        assert.equal(done(), false);

        restore();
        await settle(orch);
        assert.equal(done(), true, "復旧できたら行う");
      } finally {
        if (existsSync(dirOf(s, 1))) restore();
      }
    });
  }

  it("やり直す間に state.json が無くなれば、停止にする", T, async () => {
    const s = setup();
    const restore = await unwritableClosing(s, 1, { status: "running" });
    try {
      const orch = s.make();
      orch.recover();
      await orch.tick();
      rmSync(join(dirOf(s, 1), "state.json"));
      await orch.tick();
      restore();
      await settle(orch);
      assert.deepEqual(s.tracker.labelsOf("1"), ["ai:needs-human"]);
      assert.deepEqual(closings(s, 1), ["resumed", null]);
      assert.deepEqual(lastStop(s, 1).allowedActions, ["abort"]);
      assert.match(lastStop(s, 1).message, /state\.json.*無くな/);
      assert.equal(attemptsOf(s, 1), 1);
    } finally {
      restore();
    }
  });
});

describe("再試行を待つ間に state.json が無くなった run", { concurrency: 3 }, () => {
  /** 再試行を待つ間に state.json を消す。再試行の時刻は、まだ来ていない */
  async function lost() {
    const c = clock();
    const s = setup({}, { now: c.now });
    s.tracker.add({ number: 1, title: "[flaky]", body, labels: ["ai:ready"] });
    await s.orch.tick();
    const deadline = Date.now() + 60_000;
    while (stateOf(s, 1).status !== "retry_wait") {
      assert.ok(Date.now() < deadline, "再試行待ちにならない");
      await sleep(20);
      await s.orch.tick();
    }
    rmSync(join(dirOf(s, 1), "state.json"));
    return { s, c };
  }

  async function lostWhileWaiting() {
    const { s, c } = await lost();
    c.ms += 10;
    await settle(s.orch);
    return { s, c };
  }

  it("実行中に無くなった場合と同じ停止にする", T, async () => {
    const { s } = await lostWhileWaiting();
    assert.deepEqual(s.tracker.labelsOf("1"), ["ai:needs-human"]);
    const stop = lastStop(s, 1);
    assert.deepEqual([stop.kind, stop.allowedActions], ["needs_human", ["abort"]]);
    assert.match(stop.message, /state\.json.*無くな/);
    assert.equal(s.tracker.comments.get("1")!.length, 1);
    assert.deepEqual([s.orch.pendingRetries, s.orch.runningCount, attemptsOf(s, 1)], [0, 0, 1]);
  });

  it("停止は、tick や再起動を繰り返しても増えず、abort で終えられる", T, async () => {
    const { s } = await lostWhileWaiting();
    const orch = s.make();
    orch.recover();
    for (let i = 0; i < 3; i++) await orch.tick();
    assert.equal(readStops(dirOf(s, 1)).length, 1);
    assert.equal(s.tracker.comments.get("1")!.length, 1);

    reply(s, 1, { action: "abort" });
    await settle(orch);
    assert.deepEqual(s.tracker.labelsOf("1"), []);
    assert.deepEqual(closings(s, 1), ["aborted"]);
    assert.equal(attemptsOf(s, 1), 1);
  });

  it("閉じた issue なら、停止もコメントも作らず、ラベルを外す", T, async () => {
    const { s, c } = await lost();
    s.tracker.close("1");
    c.ms += 10;
    await settle(s.orch);
    assert.deepEqual(s.tracker.labelsOf("1"), []);
    assert.equal(readStops(dirOf(s, 1)).length, 0);
    assert.equal(s.tracker.comments.get("1"), undefined);
  });

  it("run のファイルを消して ai:ready を付け直せば、新しい run として始める", T, async () => {
    const { s, c } = await lost();
    rmSync(dirOf(s, 1), { recursive: true });
    s.tracker.issues.get("1")!.title = "[ok]";
    s.tracker.humanLabels("1", "ai:ready");
    c.ms += 10;
    await settle(s.orch);
    assert.deepEqual(s.tracker.labelsOf("1"), ["ai:review"]);
    assert.equal(readStops(dirOf(s, 1)).length, 0);
  });

  it("issue を取得できなければ何も決めず、次の機会に確かめる", T, async () => {
    const { s, c } = await lost();
    s.tracker.close("1");
    s.tracker.failNext("getIssue", 1);
    c.ms += 10;
    await s.orch.tick();
    assert.equal(readStops(dirOf(s, 1)).length, 0);
    assert.equal(s.orch.pendingRetries, 1);
    assert.deepEqual(s.tracker.labelsOf("1"), ["ai:running"]);

    c.ms += 10;
    await settle(s.orch);
    assert.deepEqual(s.tracker.labelsOf("1"), []);
  });
});

describe("sandbox.pid を書けない起動", { concurrency: 3 }, () => {
  const requestPath = (s: Setup) => join(dirOf(s, 1), "out", "request.json");

  /** この run の sandbox として動いているプロセスの PID */
  const alive = (s: Setup) =>
    execFileSync("ps", ["-A", "-ww", "-o", "pid=,command="], { encoding: "utf8" })
      .split("\n")
      .filter((line) => line.includes(requestPath(s)))
      .map((line) => Number.parseInt(line, 10));

  const pidPath = (s: Setup) => join(dirOf(s, 1), "out", "sandbox.pid");
  /** 存在しないディレクトリを指すリンクを置き、sandbox.pid の書き込みを失敗させる */
  function blockPid(s: Setup) {
    mkdirSync(join(dirOf(s, 1), "out"), { recursive: true });
    rmSync(pidPath(s), { force: true });
    symlinkSync(join(s.root, "no-such-dir", "pid"), pidPath(s));
  }

  /** テストが失敗しても sandbox を残さない */
  async function cleanup(s: Setup) {
    await s.orch.shutdown();
    for (const pid of alive(s)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // 終了している
      }
    }
  }

  async function tickUntil(s: Setup, done: () => boolean, what: string) {
    const deadline = Date.now() + 30_000;
    while (!done()) {
      assert.ok(Date.now() < deadline, what);
      await s.orch.tick();
      await sleep(20);
    }
  }

  it("起動した sandbox を止めてから起動の失敗として扱い、再試行で run が進む", T, async () => {
    const c = clock();
    const s = setup({ retryBackoffMs: 1_000 }, { now: c.now });
    // release を置くまで終わらないので、止めなければ残り続ける
    s.tracker.add({ number: 1, title: "[gate]", body, labels: ["ai:ready"] });
    blockPid(s);
    try {
      await tickUntil(s, () => stateOf(s, 1)?.status === "retry_wait", "起動の失敗にならない");
      assert.deepEqual(alive(s), [], "失敗として扱う時点で、sandbox は止まっている");
      assert.equal(stateOf(s, 1).retries, 1);
      assert.deepEqual([s.orch.runningCount, s.orch.pendingRetries], [0, 1]);

      rmSync(pidPath(s), { force: true });
      c.ms += 1_000;
      await tickUntil(s, () => s.orch.runningCount === 1, "再試行で起動しない");
      assert.equal(alive(s).length, 1, "同時に動くのは 1 つ");
      writeFileSync(join(dirOf(s, 1), "out", "release"), "");
      await settle(s.orch);
      assert.deepEqual(s.tracker.labelsOf("1"), ["ai:review"]);
      assert.deepEqual(alive(s), []);
    } finally {
      await cleanup(s);
    }
  });

  it("書けないままなら、再試行の上限で停止にし、sandbox を残さない", T, async () => {
    const s = setup();
    s.tracker.add({ number: 1, title: "[gate]", body, labels: ["ai:ready"] });
    /** 起動するたびの、その直前に動いていた sandbox の数 */
    const before: number[] = [];
    const start = s.runner.start.bind(s.runner);
    s.runner.start = (req) => {
      before.push(alive(s).length);
      blockPid(s);
      return start(req);
    };
    try {
      await tickUntil(s, () => stateOf(s, 1)?.status === "waiting_human", "停止にならない");
      await settle(s.orch);
      assert.deepEqual(before, [0, 0], "前の sandbox が動いている間は起動しない");
      assert.deepEqual(alive(s), []);
      assert.equal(lastStop(s, 1).kind, "needs_human");
      assert.match(lastStop(s, 1).message, /sandbox を起動できませんでした（再試行 1回後）/);
      assert.deepEqual(s.tracker.labelsOf("1"), ["ai:needs-human"]);
    } finally {
      await cleanup(s);
    }
  });
});
