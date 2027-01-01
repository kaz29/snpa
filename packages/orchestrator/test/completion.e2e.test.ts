import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { readStatus } from "@snpa/common";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import type { LogLevel } from "../src/orchestrator/ports.js";
import { StateUnreadableError, loadState, saveState } from "../src/orchestrator/state.js";
import { T, attemptsOf, body, clock, completionOf, dirOf, setup, sleep, stateJson, stateOf, switchScenario, type Setup } from "./helpers.js";

/* 完了時のコメントと Draft の解除を、state.json の 1 つの記録で扱う（docs/specs/issue-243.md） */

const DONE = /PRを作成しました/;
const STOPPED = /処理が止まり/;

function add(s: Setup, n: number, title = "[ok]") {
  s.tracker.add({ number: n, title, body, labels: ["ai:ready"] });
}

async function until(orch: Orchestrator, cond: () => boolean, what: string) {
  const deadline = Date.now() + 60_000;
  while (!cond()) {
    assert.ok(Date.now() < deadline, `timeout: ${what}`);
    await orch.tick();
    await sleep(30);
  }
}

/**
 * 着手して run が終わるまで回し、その後も何回か回す。
 * 投稿に失敗し続けている間は tick の件数が 0 にならないので、settle は使わない
 */
async function quiet(orch: Orchestrator) {
  await orch.tick();
  await until(orch, () => orch.runningCount === 0 && orch.pendingRetries === 0, "run の終了");
  for (let i = 0; i < 3; i++) await orch.tick();
}

/** 再起動して、やり直しが一通り済むまで回す */
async function restarted(s: Setup) {
  const orch = s.make();
  orch.recover();
  await quiet(orch);
  return orch;
}

/** 本文が当てはまるコメントの投稿を、止めるまで失敗させる。ほかのコメントは投稿できる */
function failComments(s: Setup, pattern = DONE) {
  const original = s.tracker.addComment.bind(s.tracker);
  const fail = { on: true };
  s.tracker.addComment = async (id, text) => {
    if (fail.on && pattern.test(text)) throw new Error("addComment failed");
    return original(id, text);
  };
  return fail;
}

/** Draft の解除とコメントの投稿を、呼ばれた順に記録する（失敗した呼び出しも含む） */
function recordCalls(s: Setup) {
  const calls: string[] = [];
  const ready = s.tracker.markReadyForReview.bind(s.tracker);
  const comment = s.tracker.addComment.bind(s.tracker);
  s.tracker.markReadyForReview = async (number) => {
    calls.push("ready");
    return ready(number);
  };
  s.tracker.addComment = async (id, text) => {
    calls.push("comment");
    return comment(id, text);
  };
  return calls;
}

const commentsOf = (s: Setup, n: number) => (s.tracker.comments.get(String(n)) ?? []).map((c) => c.body);
const readyCount = (s: Setup, n: number) => s.tracker.readyCalls.filter((c) => c.number === n).length;

function writeState(s: Setup, n: number, state: Record<string, unknown>) {
  writeFileSync(join(dirOf(s, n), "state.json"), JSON.stringify(state, null, 2));
}

/** 完了した run を作り、PR を Draft に戻してコメントと呼び出しの記録を消してから、state.json に項目を足す */
async function doneRun(s: Setup, n: number, extra: Record<string, unknown>) {
  add(s, n);
  await quiet(s.orch);
  s.tracker.pull(n).draft = true;
  s.tracker.readyCalls = [];
  s.tracker.comments.delete(String(n));
  writeState(s, n, { ...stateJson(s, n), ...extra });
}

function assertNoOldFields(s: Setup, n: number) {
  const state = stateJson(s, n);
  assert.deepEqual(["pendingReady" in state, "pendingComment" in state], [false, false], "以前の項目は、新しくは書かない");
}

describe("完了の記録", { concurrency: 4 }, () => {
  it("完了すると、残っている用事を id の付いた 1 つの記録に持ち、済んだものから消して、用事が無くなれば記録も消す", T, async () => {
    const s = setup();
    const fail = failComments(s);
    s.tracker.readyFails = true;
    add(s, 1);
    await quiet(s.orch);
    const first = completionOf(s, 1)!;
    assert.ok(typeof first?.id === "string" && first.id !== "", JSON.stringify(first));
    assert.equal(first.ready, 1);
    assert.match(first.comment!, DONE);
    assertNoOldFields(s, 1);

    s.tracker.readyFails = false;
    await quiet(s.orch);
    assert.deepEqual(completionOf(s, 1), { id: first.id, since: first.since, comment: first.comment }, "済んだ用事だけを消す");

    fail.on = false;
    await quiet(s.orch);
    assert.equal(completionOf(s, 1), undefined);
    assert.equal(commentsOf(s, 1).length, 1);
    assert.equal(readyCount(s, 1), s.tracker.readyCalls.length);
    assertNoOldFields(s, 1);
  });

  it("両方を実行できるときは、Draft の解除、コメントの順に行う。再起動後のやり直しも同じ", T, async () => {
    const s = setup();
    const fail = failComments(s, /./);
    s.tracker.readyFails = true;
    const calls = recordCalls(s);
    add(s, 2);
    await s.orch.tick();
    await until(s.orch, () => s.orch.runningCount === 0, "run の完了");
    assert.deepEqual(calls.slice(0, 2), ["ready", "comment"]);

    fail.on = false;
    s.tracker.readyFails = false;
    calls.length = 0;
    await restarted(s);
    assert.deepEqual(calls, ["ready", "comment"]);
  });

  it("ラベルを反映できない間も、コメントは投稿し、Draft の解除だけを残す", T, async () => {
    const s = setup();
    add(s, 3);
    await s.orch.tick();
    s.tracker.failNext("setLabels", 1_000);
    await until(s.orch, () => s.orch.runningCount === 0, "run の完了");
    assert.equal(commentsOf(s, 3).length, 1);
    assert.deepEqual([completionOf(s, 3)?.ready, completionOf(s, 3)?.comment], [3, undefined]);

    s.tracker.failNext("setLabels", 0);
    await restarted(s);
    assert.equal(s.tracker.pull(3).draft, false);
    assert.equal(completionOf(s, 3), undefined);
    assert.equal(commentsOf(s, 3).length, 1);
  });

  it("Draft を外す権限が無ければ、その用事だけをやめ、投稿できていないコメントは後で投稿する", T, async () => {
    const s = setup();
    const fail = failComments(s);
    s.tracker.denyReady(4);
    add(s, 4);
    await quiet(s.orch);
    assert.deepEqual([completionOf(s, 4)?.ready, !!completionOf(s, 4)?.comment], [undefined, true]);

    fail.on = false;
    await restarted(s);
    assert.equal(commentsOf(s, 4).length, 1);
    assert.equal(readyCount(s, 4), 1);
    assert.equal(completionOf(s, 4), undefined);
  });

  for (const restart of [false, true]) {
    it(`ai:ready を付け直すと、Draft の解除だけを取りやめ、未投稿のコメントは投稿する${restart ? "（間に再起動）" : ""}`, T, async () => {
      const s = setup({ concurrency: 1 });
      const fail = failComments(s);
      s.tracker.readyFails = true;
      add(s, 5);
      await quiet(s.orch);
      // 次の run が着手できないように、ほかの run で枠を埋める
      add(s, 6, "[gate]");
      await until(s.orch, () => s.orch.runningCount === 1, "ほかの run の開始");
      s.tracker.humanLabels("5", "ai:ready");
      s.tracker.readyFails = false;
      const before = readyCount(s, 5);

      const orch = restart ? s.make() : s.orch;
      if (restart) orch.recover(); // 前の枠は数えないので、次の run はすぐ着手しうる
      fail.on = false;
      await orch.tick();
      assert.equal(commentsOf(s, 5).filter((c) => DONE.test(c)).length, 1);
      assert.equal(readyCount(s, 5), before);
      assert.equal(s.tracker.pull(5).draft, true);
      if (!restart) assert.equal(completionOf(s, 5), undefined);

      writeFileSync(join(dirOf(s, 6), "out", "release"), "");
      await quiet(orch);
    });
  }

  it("次の run が止まっても、前の完了の未投稿のコメントは投稿し、Draft は外さない", T, async () => {
    const s = setup();
    const fail = failComments(s);
    s.tracker.readyFails = true;
    add(s, 7);
    await quiet(s.orch);
    switchScenario(s, 7, "[cancelled]");
    s.tracker.humanLabels("7", "ai:ready");
    s.tracker.readyFails = false;
    const before = readyCount(s, 7);
    await quiet(s.orch);
    assert.equal(attemptsOf(s, 7), 2);
    assert.deepEqual([completionOf(s, 7)?.ready, !!completionOf(s, 7)?.comment], [undefined, true]);

    fail.on = false;
    await restarted(s);
    assert.equal(commentsOf(s, 7).filter((c) => DONE.test(c)).length, 1);
    assert.equal(readyCount(s, 7), before);
    assert.equal(s.tracker.pull(7).draft, true);
    assert.equal(completionOf(s, 7), undefined);
  });

  it("未投稿のうちに次の完了ができたら、記録を置き換え、新しいコメントだけを投稿する", T, async () => {
    const s = setup();
    const fail = failComments(s, /実装/);
    add(s, 8);
    await quiet(s.orch);
    const first = completionOf(s, 8)!;

    switchScenario(s, 8, "[no_pr]");
    s.tracker.humanLabels("8", "ai:ready");
    await quiet(s.orch);
    assert.equal(attemptsOf(s, 8), 2);
    const second = completionOf(s, 8)!;
    assert.notEqual(second.id, first.id);
    assert.match(second.comment!, /PR URLが取得できていません/);

    fail.on = false;
    await restarted(s);
    assert.deepEqual(commentsOf(s, 8), [second.comment]);
  });

  for (const task of ["comment", "ready"] as const) {
    it(`${task === "comment" ? "コメントの投稿" : "Draft の解除"}の間に記録が置き換わったら、新しい記録の用事は消さない`, T, async () => {
      const s = setup();
      const next = task === "comment" ? { id: "next", comment: "新しい記録のコメント" } : { id: "next", ready: 900 };
      let replaced = false;
      const replace = () => {
        if (replaced) return;
        replaced = true;
        writeState(s, 9, { ...stateJson(s, 9), completion: next });
      };
      const comment = s.tracker.addComment.bind(s.tracker);
      const ready = s.tracker.markReadyForReview.bind(s.tracker);
      s.tracker.addComment = async (id, text) => {
        if (task === "comment") replace();
        return comment(id, text);
      };
      s.tracker.markReadyForReview = async (number) => {
        if (task === "ready") replace();
        return ready(number);
      };
      add(s, 9);
      await s.orch.tick();
      await until(s.orch, () => s.orch.runningCount === 0, "run の完了");
      assert.ok(replaced);

      await restarted(s);
      if (task === "comment") assert.equal(commentsOf(s, 9).filter((c) => c === next.comment).length, 1);
      else assert.equal(s.tracker.pull(900).draft, false);
    });
  }

  for (const restart of [false, true]) {
    it(`権限の不足で後回しにする停止のコメントは、コメントだけの記録にし、ai:ready が付いていても投稿する${restart ? "（前の完了の未投稿のコメントは置き換える）" : ""}`, T, async () => {
      const s = setup();
      const n = 10;
      const fail = failComments(s, DONE);
      add(s, n);
      if (restart) {
        s.tracker.readyFails = true;
        await quiet(s.orch);
        assert.match(completionOf(s, n)!.comment!, DONE);
        switchScenario(s, n, "[fatal]");
        s.tracker.humanLabels(String(n), "ai:ready");
      } else {
        switchScenario(s, n, "[fatal]");
      }
      s.tracker.denyLabels(() => readStatus(join(dirOf(s, n), "out"))?.state === "failed");
      const orch = restart ? s.make() : s.orch;
      if (restart) orch.recover();
      const recorded = () => existsSync(join(dirOf(s, n), "state.json")) && STOPPED.test(completionOf(s, n)?.comment ?? "");
      await until(orch, recorded, "停止のコメントの記録");
      assert.equal(completionOf(s, n)!.ready, undefined);
      assert.ok(completionOf(s, n)!.id);
      assertNoOldFields(s, n);

      s.tracker.allowLabels();
      s.tracker.readyFails = false;
      fail.on = false;
      const before = readyCount(s, n);
      switchScenario(s, n, "[gate]");
      s.tracker.humanLabels(String(n), "ai:ready");
      const again = s.make();
      again.recover();
      await until(again, () => again.runningCount === 1, "次の run の開始");
      for (let i = 0; i < 3; i++) await again.tick();
      assert.equal(commentsOf(s, n).filter((c) => STOPPED.test(c)).length, 1);
      assert.equal(commentsOf(s, n).filter((c) => DONE.test(c)).length, 0);
      assert.equal(readyCount(s, n), before);
      assert.equal(completionOf(s, n), undefined);

      writeFileSync(join(dirOf(s, n), "out", "release"), "");
      await quiet(again);
    });
  }

  it("投稿できていないコメントがある run のファイルは、保持期間を過ぎても、投稿するまで消さない", T, async () => {
    const c = clock();
    const s = setup({ runsRetentionDays: 1, sandbox: { cleanIntervalMs: 1 } }, { now: c.now });
    const fail = failComments(s);
    add(s, 11);
    await s.orch.tick();
    await until(s.orch, () => s.orch.runningCount === 0, "run の完了");
    s.tracker.close("11");
    for (let i = 0; i < 5; i++) {
      c.ms += 24 * 60 * 60_000;
      await s.orch.tick();
    }
    assert.ok(loadState(s.config.runsRoot, "issue-11"), "投稿の前に消さない");

    fail.on = false;
    const removed = () => {
      c.ms += 24 * 60 * 60_000;
      return loadState(s.config.runsRoot, "issue-11") === null;
    };
    await until(s.orch, removed, "投稿の後に消す");
    assert.equal(commentsOf(s, 11).length, 1);
  });
});

describe("以前の版の state.json に残った用事", { concurrency: 4 }, () => {
  const old = (n: number) => ({ pendingReady: n, pendingComment: `実装が完了し、PRを作成しました。 ${n}` });

  it("pendingReady と pendingComment は、更新した後に Draft の解除、コメントの順で 1 回ずつ行う", T, async () => {
    const s = setup();
    await doneRun(s, 21, old(21));
    const calls = recordCalls(s);
    await restarted(s);
    await restarted(s);
    assert.deepEqual(calls, ["ready", "comment"]);
    assert.equal(s.tracker.pull(21).draft, false);
    assert.deepEqual(commentsOf(s, 21), [old(21).pendingComment]);
    assert.equal(completionOf(s, 21), undefined);
    assertNoOldFields(s, 21);
  });

  it("pendingComment だけが残っていれば、投稿した後に記録を消す", T, async () => {
    const s = setup();
    await doneRun(s, 26, { pendingComment: old(26).pendingComment });
    await restarted(s);
    assert.deepEqual(commentsOf(s, 26), [old(26).pendingComment]);
    assert.deepEqual(s.tracker.readyCalls, []);
    assert.equal(completionOf(s, 26), undefined);
    assertNoOldFields(s, 26);
  });

  it("pendingReady だけが残っていれば、Draft を外した後に記録を消す", T, async () => {
    const s = setup();
    await doneRun(s, 27, { pendingReady: 27 });
    await restarted(s);
    assert.equal(s.tracker.pull(27).draft, false);
    assert.equal(readyCount(s, 27), 1);
    assert.deepEqual(commentsOf(s, 27), []);
    assert.equal(completionOf(s, 27), undefined);
    assertNoOldFields(s, 27);
  });

  it("pendingReady だけが残っていて ai:ready が付いていれば、取りやめて記録を消す", T, async () => {
    const s = setup();
    await doneRun(s, 28, { pendingReady: 28 });
    // 次の run が state を書き直すと取りやめの結果が分からないので、回答待ちにして着手させない
    s.tracker.humanLabels("28", "ai:blocked");
    s.tracker.humanLabels("28", "ai:ready");
    await restarted(s);
    assert.equal(attemptsOf(s, 28), 1);
    assert.deepEqual(s.tracker.readyCalls, []);
    assert.equal(completionOf(s, 28), undefined);
    assertNoOldFields(s, 28);
  });

  it("一部が失敗したら、残った用事だけを新しい記録の形で保存し、次の再起動でも続ける", T, async () => {
    const s = setup();
    await doneRun(s, 22, old(22));
    const fail = failComments(s);
    await restarted(s);
    assert.equal(s.tracker.pull(22).draft, false);
    assert.deepEqual([completionOf(s, 22)?.ready, completionOf(s, 22)?.comment], [undefined, old(22).pendingComment]);
    assert.ok(completionOf(s, 22)!.id);
    assertNoOldFields(s, 22);

    fail.on = false;
    await restarted(s);
    assert.deepEqual(commentsOf(s, 22), [old(22).pendingComment]);
    assert.equal(readyCount(s, 22), 1);
    assert.equal(completionOf(s, 22), undefined);
  });

  it("すべて失敗しても、次の再起動で続ける", T, async () => {
    const s = setup();
    await doneRun(s, 25, old(25));
    const fail = failComments(s);
    s.tracker.readyFails = true;
    await restarted(s);

    fail.on = false;
    s.tracker.readyFails = false;
    await restarted(s);
    assert.equal(s.tracker.pull(25).draft, false);
    assert.deepEqual(commentsOf(s, 25), [old(25).pendingComment]);
  });

  it("pendingReady はラベルの反映を待ち、pendingComment は待たない", T, async () => {
    const s = setup();
    await doneRun(s, 23, { ...old(23), pendingLabel: { label: "ai:review", since: new Date().toISOString() } });
    s.tracker.failNext("setLabels", 1_000);
    const orch = await restarted(s);
    assert.deepEqual(commentsOf(s, 23), [old(23).pendingComment]);
    assert.deepEqual(s.tracker.readyCalls, []);

    s.tracker.failNext("setLabels", 0);
    await quiet(orch);
    assert.equal(s.tracker.pull(23).draft, false);
  });

  it("ai:ready が付いていれば、pendingReady は取りやめ、pendingComment は投稿する", T, async () => {
    const s = setup();
    await doneRun(s, 24, old(24));
    switchScenario(s, 24, "[gate]");
    s.tracker.humanLabels("24", "ai:ready");
    const orch = s.make();
    orch.recover();
    await until(orch, () => orch.runningCount === 1, "次の run の開始");
    for (let i = 0; i < 3; i++) await orch.tick();
    assert.deepEqual(s.tracker.readyCalls, []);
    assert.ok(commentsOf(s, 24).includes(old(24).pendingComment));
    assertNoOldFields(s, 24);

    writeFileSync(join(dirOf(s, 24), "out", "release"), "");
    await quiet(orch);
  });
});

describe("state.json の知らない項目", { concurrency: 4 }, () => {
  const base = { runId: "issue-1", issueId: "1", issueNumber: 1, branch: "ai/issue-1", baseSha: "x", specPath: "x.md", stack: "node", status: "done" };
  const at = "2027-01-01T00:00:00.000Z";

  it("読んで保存しても、内側の項目まで残る", () => {
    const s = setup();
    const extra = { future: 1, nested: { list: [1, "a", null] } };
    const written = {
      ...base,
      round: 0,
      retries: 0,
      loopStart: 0,
      needsClean: false,
      resolutions: [],
      futureField: extra,
      pendingLabel: { label: null, since: at, ...extra },
      lastClosed: { stopId: "001", reason: "resumed", ...extra },
      completion: { id: "c1", comment: "本文", ...extra },
    };
    saveState(s.config.runsRoot, base as never); // run のディレクトリを作る
    writeState(s, 1, written);
    saveState(s.config.runsRoot, loadState(s.config.runsRoot, "issue-1")!);
    assert.deepEqual(stateJson(s, 1), written);
  });

  it("完了の記録の形が壊れていれば、読めない state として扱う", () => {
    const s = setup();
    saveState(s.config.runsRoot, base as never);
    for (const completion of [{ comment: "id が無い" }, { id: "c1", ready: "x" }, { id: "c1", comment: 1 }]) {
      writeState(s, 1, { ...base, completion });
      assert.throws(() => loadState(s.config.runsRoot, "issue-1"), StateUnreadableError, JSON.stringify(completion));
    }
  });

  it("run をもう一度進めても、知らない項目は残る", T, async () => {
    const s = setup();
    await doneRun(s, 31, { futureField: { a: 1 } });
    s.tracker.humanLabels("31", "ai:ready");
    await quiet(s.orch);
    assert.equal(attemptsOf(s, 31), 2);
    assert.deepEqual(stateJson(s, 31).futureField, { a: 1 });
  });

  it("完了の記録の知らない用事は、知っている用事を済ませた後も残し、エラーにしない", T, async () => {
    const s = setup();
    await doneRun(s, 32, { completion: { id: "c1", ready: 32, comment: "本文", futureTask: { a: 1 } } });
    const errors: string[] = [];
    const orch = new Orchestrator({
      config: s.config,
      tracker: s.tracker,
      proposer: s.proposer,
      git: s.git,
      runner: s.runner,
      log: (level: LogLevel, message) => level === "error" && errors.push(message),
    });
    orch.recover();
    await quiet(orch);
    assert.equal(s.tracker.pull(32).draft, false);
    assert.deepEqual(commentsOf(s, 32), ["本文"]);
    assert.deepEqual(completionOf(s, 32), { id: "c1", futureTask: { a: 1 } });
    assert.deepEqual(errors, []);
    assert.equal(stateOf(s, 32).status, "done");
  });
});
