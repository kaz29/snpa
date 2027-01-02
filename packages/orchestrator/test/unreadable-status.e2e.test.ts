import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { readStops } from "@snpa/common";
import { T, attemptsOf, body, clock, dirOf, lastStop, reply, settle, setup, sleep, stateOf, switchScenario, type Setup } from "./helpers.js";

/* 読めない status.json（版が混ざって知らない値がある、壊れている）を「無い」と扱わない（docs/specs/issue-245.md） */

const BRANCH = "ai/issue-1";

function add(s: Setup, title: string) {
  s.tracker.add({ number: 1, title, body, labels: ["ai:ready"] });
}

/** push を呼んだ回数を数える */
function watchPush(s: Setup) {
  const pushed: string[] = [];
  const push = s.git.push.bind(s.git);
  s.git.push = async (wd, branch, timeoutMs) => {
    pushed.push(branch);
    await push(wd, branch, timeoutMs);
  };
  return pushed;
}

/** resume できる needs_human で止まり、読めない理由と版の確認を出している */
function assertStopped(s: Setup, reason: RegExp = /status\.json/) {
  const stop = lastStop(s, 1);
  assert.deepEqual([stop.kind, stop.allowedActions], ["needs_human", ["resume", "abort"]], stop.message);
  assert.match(stop.message, /status\.json/);
  assert.match(stop.message, reason);
  assert.match(stop.message, /版/);
  assert.match(stop.message, /混ざ/);
  assert.equal(stateOf(s, 1).status, "waiting_human");
  assert.deepEqual(s.tracker.labelsOf("1"), ["ai:needs-human"]);
  return stop;
}

/** 作業ブランチを push していないことと、残ったコミットの扱いを伝えている */
function assertNotPushedMessage(message: string) {
  assert.match(message, /push していません/);
  assert.match(message, /issue-1\/work/);
  assert.match(message, /コミット/);
  assert.match(message, /ai:ready/);
  assert.match(message, /作業ブランチから外れ/);
}

const remoteHas = (s: Setup, path: string) => {
  try {
    s.remoteFile(BRANCH, path);
    return true;
  } catch {
    return false;
  }
};

async function waitFor(what: () => boolean, name: string) {
  const deadline = Date.now() + 30_000;
  while (!what()) {
    if (Date.now() > deadline) throw new Error(`${name} になりません`);
    await sleep(30);
  }
}

describe("終わった run の status.json が読めない", { concurrency: 3 }, () => {
  for (const [name, title, reason] of [
    ["成功した run に知らない phase がある", "[ok] {status:phase}", /phase/],
    ["成功した run に知らない state がある", "[ok] {status:state}", /state/],
    ["質問で止まった run に知らない kind がある", "[blocked] {status:kind}", /kind/],
    ["成功した run の status.json が JSON でない", "[ok] {status:broken}", /status\.json/],
  ] as const) {
    it(`${name}と、完了にも質問にもせず、理由を出して人に渡す`, T, async () => {
      const s = setup();
      add(s, title);
      await settle(s.orch);
      assertStopped(s, reason);
      assert.equal(attemptsOf(s, 1), 1);
      assert.match(s.tracker.lastComment("1")!.body, /処理が止まり/);
      assert.deepEqual(s.tracker.readyCalls, []);
    });
  }

  it("再試行できる失敗の終了コードでも、自動では再試行しない", T, async () => {
    const s = setup();
    add(s, "[flaky] {status:phase}");
    await settle(s.orch);
    assertStopped(s, /phase/);
    assert.equal(attemptsOf(s, 1), 1);
  });

  for (const [name, title] of [
    ["失敗", "[partial_fatal] {status:phase}"],
    ["認証情報の検出", "[partial_token] {status:phase}"],
    ["中断", "[partial_cancelled] {status:phase}"],
  ] as const) {
    it(`${name}の後で読めなければ、作業ブランチを push せず、コミットが残っていることを伝える`, T, async () => {
      const s = setup();
      add(s, title);
      const pushed = watchPush(s);
      await settle(s.orch);
      assertNotPushedMessage(assertStopped(s, /phase/).message);
      assert.deepEqual(pushed, []);
      assert.equal(remoteHas(s, "partial.txt"), false);
      assert.equal(readFileSync(join(dirOf(s, 1), "work", "partial.txt"), "utf8"), "途中\n");
    });
  }

  it("人が resume で回答すると、続きを実行できる", T, async () => {
    const s = setup();
    add(s, "[ok] {status:phase}");
    await settle(s.orch);
    assertStopped(s);
    switchScenario(s, 1, "[ok]");
    reply(s, 1);
    await settle(s.orch);
    assert.deepEqual(s.tracker.labelsOf("1"), ["ai:review"]);
    assert.equal(attemptsOf(s, 1), 2);
  });

  it("人が止めた run の status.json が読めなくても、push せずに理由を出して止める", T, async () => {
    const c = clock();
    const s = setup({ sandbox: { killGraceMs: 10_000 } }, { now: c.now });
    add(s, "[stop] {status:phase}");
    const pushed = watchPush(s);
    await s.orch.tick();
    await waitFor(() => existsSync(join(dirOf(s, 1), "out", "lifecycle.log")), "起動");
    s.tracker.humanLabels("1", "ai:needs-human");
    await s.orch.tick();
    c.ms += 10_000;
    await settle(s.orch);
    assertNotPushedMessage(assertStopped(s, /phase/).message);
    assert.deepEqual(pushed, []);
  });

  it("知らない項目が増えただけなら、成功した run は今までどおり完了する", T, async () => {
    const s = setup();
    add(s, "[ok] {status:extra}");
    await settle(s.orch);
    assert.deepEqual(s.tracker.labelsOf("1"), ["ai:review"]);
    assert.ok(s.tracker.lastComment("1")!.body.includes("https://example.test/pull/1"));
  });

  it("知らない項目が増えただけなら、質問は今までどおり残る", T, async () => {
    const s = setup();
    add(s, "[blocked] {status:extra}");
    await settle(s.orch);
    assert.deepEqual([lastStop(s, 1).kind, lastStop(s, 1).blockers.map((b) => b.id)], ["blocked", ["b1"]]);
    assert.deepEqual(s.tracker.labelsOf("1"), ["ai:blocked"]);
  });
});

describe("無応答で打ち切った run の status.json", { concurrency: 3 }, () => {
  const stalled = (title: string) => {
    const s = setup({ sandbox: { stallTimeoutMs: 6_000 } });
    add(s, title);
    return s;
  };

  it("読めなければ再試行せず、無応答と読めない理由の両方を出して止める", T, async () => {
    const s = stalled("[stall] {always:phase}");
    await settle(s.orch);
    const stop = assertStopped(s, /phase/);
    assert.match(stop.message, /無応答/);
    assert.equal(attemptsOf(s, 1), 1);
  });

  it("無ければ、今までどおり再試行する", T, async () => {
    const s = stalled("[stall] {always:none}");
    await settle(s.orch);
    assert.equal(attemptsOf(s, 1), 2);
    assert.equal(lastStop(s, 1).kind, "failed");
  });
});

describe("再起動後の復旧で、実行中の run の status.json を確かめる", { concurrency: 3 }, () => {
  /** 途中のコミットがある run を残したまま終了し、次の起動で復旧する */
  async function restarted(title: string) {
    const s = setup();
    add(s, title);
    await s.orch.tick();
    await waitFor(() => existsSync(join(dirOf(s, 1), "out", "lifecycle.log")), "起動");
    await s.orch.shutdown();
    assert.equal(stateOf(s, 1).status, "running");
    const pushed = watchPush(s);
    const next = s.make();
    next.recover();
    await settle(next);
    return { s, next, pushed };
  }

  it("読めなければ sandbox を再開せず、push もせずに、理由を出して止める", T, async () => {
    const { s, next, pushed } = await restarted("[stop] {always:phase}");
    assertNotPushedMessage(assertStopped(s, /phase/).message);
    assert.equal(attemptsOf(s, 1), 1);
    assert.deepEqual(pushed, []);
    assert.equal(remoteHas(s, "partial.txt"), false);

    const again = s.make(); // もう一度再起動しても、停止は増えず、再開もしない
    again.recover();
    await settle(again);
    assert.equal(readStops(dirOf(s, 1)).length, 1);
    assert.equal(attemptsOf(s, 1), 1);
    await next.shutdown();
  });

  it("壊れていても再開しない", T, async () => {
    const s = setup();
    add(s, "[stop]");
    await s.orch.tick();
    await waitFor(() => existsSync(join(dirOf(s, 1), "out", "lifecycle.log")), "起動");
    await s.orch.shutdown();
    writeFileSync(join(dirOf(s, 1), "out", "status.json"), "{");
    const next = s.make();
    next.recover();
    await settle(next);
    assertStopped(s);
    assert.equal(attemptsOf(s, 1), 1);
  });

  for (const [name, title] of [
    ["無ければ", "[stop] {always:none}"],
    ["知らない項目が増えただけなら", "[stop] {always:extra}"],
  ] as const) {
    it(`${name}、今までどおり再開する`, T, async () => {
      const { s } = await restarted(title);
      assert.deepEqual(s.tracker.labelsOf("1"), ["ai:review"]);
      assert.equal(attemptsOf(s, 1), 2);
    });
  }
});
