import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { readStatus, readStops } from "@snpa/common";
import { T, attemptsOf, body, clock, closings, dirOf, lastStop, reply, requestOf, settle, setup, sleep, stateOf, switchScenario, type Setup } from "./helpers.js";

/* sandbox が終わった後、結果を扱う前に snpa start が止まったときの、次の起動（docs/specs/issue-254.md） */

const BRANCH = "ai/issue-1";

function add(s: Setup, title: string) {
  s.tracker.add({ number: 1, title, body, labels: ["ai:ready"] });
}

async function waitFor(what: () => boolean, name: string) {
  const deadline = Date.now() + 30_000;
  while (!what()) {
    if (Date.now() > deadline) throw new Error(`${name} になりません`);
    await sleep(30);
  }
}

/** sandbox が最終の状態を書いて終わるのを待つ。tick を回さないので、結果はまだ扱われていない */
async function untilSandboxExited(s: Setup) {
  const out = join(dirOf(s, 1), "out");
  await waitFor(() => {
    const status = readStatus(out);
    return !!status && status.state !== "running" && !existsSync(join(out, "sandbox.pid"));
  }, "sandbox の終了");
}

/** sandbox が終わった直後に強制終了された状態にする。元のオーケストレーターは、以後 tick しない */
async function finishedButUnhandled(title: string, over: Parameters<typeof setup>[0] = {}, opts: Parameters<typeof setup>[1] = {}) {
  const s = setup(over, opts);
  add(s, title);
  await s.orch.tick();
  await untilSandboxExited(s);
  assert.equal(stateOf(s, 1).status, "running", "前提: 結果を扱う前");
  return s;
}

/** sandbox の起動を数える */
function watchStart(s: Setup) {
  const started: string[] = [];
  const start = s.runner.start.bind(s.runner);
  s.runner.start = (req) => {
    started.push(req.runId);
    return start(req);
  };
  return started;
}

async function restart(s: Setup) {
  const next = s.make();
  next.recover();
  await settle(next);
  return next;
}

const remoteHas = (s: Setup, path: string) => {
  try {
    s.remoteFile(BRANCH, path);
    return true;
  } catch {
    return false;
  }
};

describe("再起動: 終わっていた run は、sandbox を起動せずに結果を扱う", { concurrency: 3 }, () => {
  it("成功していれば、PR を伝えてレビュー待ちにする。もう一度再起動しても、繰り返さない", T, async () => {
    const s = await finishedButUnhandled("[ok]");
    const started = watchStart(s);
    await restart(s);
    assert.deepEqual(started, []);
    assert.equal(attemptsOf(s, 1), 1);
    assert.deepEqual(s.tracker.labelsOf("1"), ["ai:review"]);
    assert.equal(stateOf(s, 1).status, "done");
    assert.equal(s.tracker.comments.get("1")!.length, 1);
    assert.match(s.tracker.lastComment("1")!.body, /https:\/\/example\.test\/pull\/1/);
    assert.equal(s.tracker.pull(1).draft, false);

    await restart(s);
    assert.deepEqual(started, []);
    assert.equal(s.tracker.comments.get("1")!.length, 1);
  });

  it("質問で止まっていれば、同じ質問で回答待ちにする。回答すれば続けられる", T, async () => {
    const s = await finishedButUnhandled("[blocked]");
    const started = watchStart(s);
    await restart(s);
    assert.deepEqual(started, []);
    assert.equal(attemptsOf(s, 1), 1);
    const stop = lastStop(s, 1);
    assert.deepEqual([stop.kind, stop.blockers.map((b) => b.id)], ["blocked", ["b1"]]);
    assert.deepEqual([stateOf(s, 1).status, stateOf(s, 1).round], ["waiting_human", 1]);
    assert.deepEqual(s.tracker.labelsOf("1"), ["ai:blocked"]);

    const next = await restart(s);
    assert.equal(readStops(dirOf(s, 1)).length, 1, "再起動しても質問を作り直さない");
    reply(s, 1);
    await settle(next);
    assert.deepEqual(s.tracker.labelsOf("1"), ["ai:review"]);
    assert.equal(attemptsOf(s, 1), 2);
  });

  it("ループの上限に達していれば、そのまま上限の停止にする", T, async () => {
    const s = await finishedButUnhandled("[loop]");
    const started = watchStart(s);
    await restart(s);
    assert.deepEqual(started, []);
    assert.equal(attemptsOf(s, 1), 1);
    assert.equal(lastStop(s, 1).kind, "loop_exceeded");
    assert.match(lastStop(s, 1).message, /指摘が解消しない/);
    assert.equal(stateOf(s, 1).status, "waiting_human");
  });

  it("再試行しない失敗なら、そのまま失敗の停止にする", T, async () => {
    const s = await finishedButUnhandled("[partial_fatal]");
    const started = watchStart(s);
    await restart(s);
    assert.deepEqual(started, []);
    assert.equal(attemptsOf(s, 1), 1);
    assert.equal(lastStop(s, 1).kind, "failed");
    assert.match(lastStop(s, 1).message, /設定が不正/);
    assert.deepEqual(s.tracker.labelsOf("1"), ["ai:failed"]);
    assert.equal(remoteHas(s, "partial.txt"), true, "今までどおり、停止の前に push する");
  });

  it("認証情報が見つかった失敗なら、作業ブランチを push しない", T, async () => {
    const s = await finishedButUnhandled("[partial_token]");
    await restart(s);
    assert.equal(attemptsOf(s, 1), 1);
    assert.equal(lastStop(s, 1).kind, "failed");
    assert.match(lastStop(s, 1).message, /認証情報が見つかった/);
    assert.equal(remoteHas(s, "partial.txt"), false);
  });

  it("再試行できる失敗なら、再試行に数え、間隔を空けてから起動する", T, async () => {
    const c = clock();
    const s = await finishedButUnhandled("[flaky]", { retryBackoffMs: 60_000 }, { now: c.now });
    const started = watchStart(s);
    const next = s.make();
    next.recover();
    for (let i = 0; i < 3; i++) await next.tick();
    assert.deepEqual(started, []);
    assert.deepEqual([stateOf(s, 1).status, stateOf(s, 1).retries], ["retry_wait", 1]);

    c.ms += 60_000;
    await settle(next);
    assert.deepEqual(s.tracker.labelsOf("1"), ["ai:review"]);
    assert.equal(attemptsOf(s, 1), 2);
  });

  it("再試行を待つ間の再起動では、扱い済みの失敗を数え直さない", T, async () => {
    const c = clock();
    const s = await finishedButUnhandled("[flaky]", { retryBackoffMs: 60_000, maxRetries: 2 }, { now: c.now });
    while (stateOf(s, 1).status !== "retry_wait") await s.orch.tick();
    const started = watchStart(s);
    const next = s.make();
    next.recover();
    for (let i = 0; i < 3; i++) await next.tick();
    assert.deepEqual(started, []);
    assert.deepEqual([stateOf(s, 1).status, stateOf(s, 1).retries], ["retry_wait", 1]);

    c.ms += 60_000;
    await settle(next);
    assert.deepEqual(s.tracker.labelsOf("1"), ["ai:review"]);
    assert.deepEqual([attemptsOf(s, 1), stateOf(s, 1).retries], [2, 1]);
  });

  it("issue を取得できなければ、間隔を空けてから結果を扱う", T, async () => {
    const c = clock();
    const s = await finishedButUnhandled("[blocked]", { retryBackoffMs: 60_000 }, { now: c.now });
    const started = watchStart(s);
    let calls = 0;
    const getIssue = s.tracker.getIssue.bind(s.tracker);
    s.tracker.getIssue = (id) => (calls++, getIssue(id));
    s.tracker.failNext("getIssue", 1);
    const next = s.make();
    next.recover();
    for (let i = 0; i < 3; i++) await next.tick();
    assert.equal(calls, 1, "間隔を空ける間は、取得し直さない");
    assert.equal(stateOf(s, 1).status, "running");

    c.ms += 60_000;
    await settle(next);
    assert.deepEqual(started, []);
    assert.equal(lastStop(s, 1).kind, "blocked");
    assert.deepEqual(s.tracker.labelsOf("1"), ["ai:blocked"]);
  });

  it("再試行を使い切っていれば、起動せずに失敗の停止にする", T, async () => {
    const s = await finishedButUnhandled("[flaky]", { maxRetries: 0 });
    const started = watchStart(s);
    await restart(s);
    assert.deepEqual(started, []);
    assert.equal(lastStop(s, 1).kind, "failed");
    assert.match(lastStop(s, 1).message, /一時的な失敗/);
  });

  it("止まっている間に issue が閉じられた成功した run は、起動せずに PR を伝えて終える", T, async () => {
    const s = await finishedButUnhandled("[ok]");
    s.tracker.close("1");
    const started = watchStart(s);
    await restart(s);
    assert.deepEqual(started, []);
    assert.equal(stateOf(s, 1).status, "done");
    assert.match(s.tracker.lastComment("1")?.body ?? "", /https:\/\/example\.test\/pull\/1/);
  });
});

describe("再起動: 中断や実行中の status.json なら、今までどおり起動し直す", { concurrency: 3 }, () => {
  it("cancelled なら起動し直す", T, async () => {
    const s = await finishedButUnhandled("[partial_cancelled]");
    await restart(s);
    assert.equal(attemptsOf(s, 1), 2);
    assert.deepEqual(s.tracker.labelsOf("1"), ["ai:review"]);
  });

  it("running のまま終わっていれば起動し直す", T, async () => {
    const s = setup();
    add(s, "[crash]");
    await s.orch.tick();
    const out = join(dirOf(s, 1), "out");
    await waitFor(() => readStatus(out)?.state === "running" && !existsSync(join(out, "sandbox.pid")), "sandbox の終了");
    await restart(s);
    assert.equal(attemptsOf(s, 1), 2);
    assert.deepEqual(s.tracker.labelsOf("1"), ["ai:review"]);
  });
});

describe("再起動: 前の回の status.json を、今回の結果と取り違えない", { concurrency: 3 }, () => {
  /** 次の起動の、state を保存した後で sandbox を起動する前に、終了させる（ラベルの更新を待つ間の shutdown） */
  function stopBeforeLaunch(s: Setup) {
    const setLabels = s.tracker.setLabels.bind(s.tracker);
    const seen = { stopped: false };
    s.tracker.setLabels = async (id, change) => {
      if (!seen.stopped && change.add?.includes("ai:running")) {
        seen.stopped = true;
        void s.orch.shutdown();
      }
      await setLabels(id, change);
    };
    return seen;
  }

  for (const [name, first, loop] of [
    ["質問への回答", "[blocked]", undefined],
    ["3 周目の質問への回答", "[loop_blocked]", 3],
    ["ループの上限への回答", "[loop]", undefined],
    ["失敗への回答", "[fatal]", undefined],
  ] as const) {
    it(`${name}の後、起動する前に止まっても、次の起動で sandbox を動かす`, T, async () => {
      const s = setup();
      add(s, first);
      await settle(s.orch);
      if (first !== "[blocked]" && first !== "[loop_blocked]") switchScenario(s, 1, "[ok]");
      reply(s, 1);
      const seen = stopBeforeLaunch(s);
      await s.orch.tick();
      assert.ok(seen.stopped);
      assert.deepEqual([stateOf(s, 1).status, attemptsOf(s, 1)], ["running", 1], "前提: 起動の前に止まった");

      await restart(s);
      assert.equal(attemptsOf(s, 1), 2);
      assert.deepEqual(s.tracker.labelsOf("1"), ["ai:review"]);
      assert.equal(readStops(dirOf(s, 1)).length, 1, "前の回の結果で、停止を増やさない");
      if (loop !== undefined) assert.equal(requestOf(s, 1).loopStart, loop, "ループ番号を引き継ぐ");
    });
  }

  it("ai:ready の付け直しの後、起動する前に止まっても、次の起動で sandbox を動かす", T, async () => {
    const s = setup();
    add(s, "[fatal]");
    await settle(s.orch);
    switchScenario(s, 1, "[ok]");
    s.tracker.humanLabels("1", "ai:ready");
    const seen = stopBeforeLaunch(s);
    await s.orch.tick();
    assert.ok(seen.stopped);

    await restart(s);
    assert.equal(attemptsOf(s, 1), 2);
    assert.deepEqual(s.tracker.labelsOf("1"), ["ai:review"]);
  });

  it("自動の再試行を起動する前に止まっても、前の回の失敗を数え直さずに起動する", T, async () => {
    const c = clock();
    const s = setup({ retryBackoffMs: 1_000 }, { now: c.now });
    add(s, "[flaky]");
    await s.orch.tick();
    await waitFor(() => readStatus(join(dirOf(s, 1), "out"))?.state === "failed", "失敗");
    while (stateOf(s, 1).status !== "retry_wait") {
      await s.orch.tick();
      await sleep(20);
    }
    const seen = stopBeforeLaunch(s);
    c.ms += 1_000;
    await s.orch.tick();
    assert.ok(seen.stopped);
    assert.deepEqual([stateOf(s, 1).status, attemptsOf(s, 1)], ["running", 1], "前提: 起動の前に止まった");

    await restart(s);
    assert.equal(attemptsOf(s, 1), 2);
    assert.equal(stateOf(s, 1).retries, 1);
    assert.deepEqual(s.tracker.labelsOf("1"), ["ai:review"]);
  });

  it("回答による再開を state.json に保存できずに止まっても、ループ番号を引き継ぐ", T, async () => {
    const s = setup();
    add(s, "[loop_blocked]");
    await settle(s.orch);
    reply(s, 1);
    const obstacle = join(dirOf(s, 1), "state.json.tmp"); // 保存に使う一時ファイルの場所をふさぐ
    mkdirSync(obstacle);
    await s.orch.tick();
    assert.deepEqual([stateOf(s, 1).status, closings(s, 1)], ["waiting_human", [null]], "前提: 保存できていない");
    rmdirSync(obstacle);

    await restart(s);
    assert.deepEqual(s.tracker.labelsOf("1"), ["ai:review"]);
    assert.equal(requestOf(s, 1).loopStart, 3);
  });
});
