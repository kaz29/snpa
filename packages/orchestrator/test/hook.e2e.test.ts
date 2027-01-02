import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { HOOK_OUTPUT, addIssue, alive, completed, fakeHook, idle, logged, processed, until, waitFor, type FakeHook } from "./hook-helpers.js";
import { T, clock, dirOf, setup, sleep, stateOf, switchScenario, type Setup } from "./helpers.js";

/* 完了の hook（docs/specs/issue-193.md） */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REVIEW = "ai:review";

interface Options {
  over?: Record<string, unknown>;
  hook?: Record<string, unknown>;
  /** 時刻を手で進める */
  manual?: boolean;
}

/** hook を設定した環境。終わったら、残ったプロセスを止める */
function env(t: TestContext, { over = {}, hook: hookOver = {}, manual = false }: Options = {}) {
  const hook = fakeHook();
  const time = manual ? clock() : undefined;
  const s = setup({ hooks: hook.hooks(hookOver), ...over }, { now: time?.now });
  const log = logged(Object.assign(s, { now: time?.now }));
  const orchestrators = [log.make()];
  const make = (config = s.config) => {
    const orch = log.make(config);
    orchestrators.push(orch);
    return orch;
  };
  const restart = (config = s.config) => {
    const orch = make(config);
    orch.recover();
    return orch;
  };
  t.after(async () => {
    await Promise.all(orchestrators.map((o) => o.shutdown()));
    hook.cleanup();
  });
  return { hook, s, log, orch: orchestrators[0]!, make, restart, time: time! };
}

/** ai:review を付ける操作を、allow するまで失敗させる */
function failReviewLabel(s: Setup) {
  const original = s.tracker.setLabels.bind(s.tracker);
  const fail = { on: true, count: 0 };
  s.tracker.setLabels = async (id, change) => {
    if (fail.on && change.add?.includes(REVIEW)) {
      fail.count++;
      throw new Error("setLabels failed");
    }
    return original(id, change);
  };
  return fail;
}

const calledTimes = (hook: FakeHook, n: number) => () => hook.calls().length >= n;

describe("完了の hook: 呼び出し", { concurrency: 4 }, () => {
  it("run が完了すると、ai:review が付いた後に 1 回だけ呼ばれ、決まった JSON が stdin に渡る", T, async (t) => {
    const { hook, s, orch, restart } = env(t);
    addIssue(s, 12, "[other_pr] 題名は渡さない");
    await until(orch, calledTimes(hook, 1), "hook の呼び出し");
    assert.ok(completed(s, 12));
    const [call] = hook.calls();
    const { deliveryId, ...rest } = call!.input;
    assert.match(deliveryId, UUID);
    assert.deepEqual(rest, {
      schemaVersion: 1,
      event: "review",
      runId: "issue-12",
      repo: { owner: "o", name: "r", apiBase: "https://api.github.com" },
      issue: { number: 12 },
      branch: "ai/issue-12",
      baseBranch: "main",
      pr: { number: 1012, url: "https://example.test/pull/1012" },
    });
    await processed(orch, hook);
    const again = restart();
    await idle(again);
    assert.equal(hook.calls().length, 1);
  });

  it("PR の URL を取得できなければ、pr は null", T, async (t) => {
    const { hook, s, orch } = env(t);
    addIssue(s, 1, "[no_pr]");
    await until(orch, calledTimes(hook, 1), "hook の呼び出し");
    assert.equal(hook.calls()[0]!.input.pr, null);
  });

  it("コマンドはシェルを通さず、引数をそのまま渡す", T, async (t) => {
    const hook = fakeHook();
    const args = ["a b", "$HOME", "; exit 1", "*"];
    const s = setup({ hooks: { review: { command: [hook.path, ...args] } } });
    t.after(() => s.orch.shutdown());
    addIssue(s, 1);
    await until(s.orch, calledTimes(hook, 1), "hook の呼び出し");
    assert.deepEqual(hook.calls()[0]!.argv, args);
  });

  it("ラベルの更新に失敗した間は呼ばれず（再起動しても）、付けられた後に 1 回呼ばれる", T, async (t) => {
    const { hook, s, orch, restart } = env(t);
    const fail = failReviewLabel(s);
    addIssue(s, 1);
    await until(orch, () => fail.count >= 2, "ラベルの更新の失敗");
    await idle(orch);
    assert.equal(hook.calls().length, 0);

    await orch.shutdown();
    const again = restart();
    await idle(again);
    assert.equal(hook.calls().length, 0);

    fail.on = false;
    await until(again, calledTimes(hook, 1), "hook の呼び出し");
    assert.ok(completed(s, 1));
    assert.equal(hook.calls()[0]!.input.runId, "issue-1");
    await processed(again, hook);
    assert.equal(hook.calls().length, 1);
  });

  it("ai:review を付ける応答が返るまでは、呼ばない", T, async (t) => {
    const { hook, s, orch } = env(t);
    const original = s.tracker.setLabels.bind(s.tracker);
    let release: (() => void) | undefined;
    s.tracker.setLabels = async (id, change) => {
      if (change.add?.includes(REVIEW)) await new Promise<void>((r) => (release = r));
      return original(id, change);
    };
    addIssue(s, 1);
    // tick は 1 つずつ回す。ai:review の付与で止まった tick は、返らないままになる
    let ticking: Promise<unknown> = Promise.resolve();
    let busy = false;
    const deadline = Date.now() + 30_000;
    while (!release) {
      assert.ok(Date.now() < deadline, "timeout: ai:review の付与");
      if (!busy) {
        busy = true;
        ticking = orch.tick().finally(() => (busy = false));
      }
      await sleep(30);
    }
    await sleep(500);
    assert.equal(hook.calls().length, 0);
    release();
    await ticking;
    await until(orch, calledTimes(hook, 1), "hook の呼び出し");
  });

  it("Draft の PR は、Draft を外した後に呼ぶ。外せない間は呼ばず、再起動しても外した後に呼ぶ", T, async (t) => {
    const { hook, s, orch, restart } = env(t);
    s.tracker.readyFails = true;
    addIssue(s, 1);
    await until(orch, () => completed(s, 1) && s.tracker.readyCalls.length >= 2, "Draft の解除の失敗");
    await idle(orch);
    assert.equal(hook.calls().length, 0);
    await orch.shutdown();
    const again = restart();
    await idle(again);
    assert.equal(hook.calls().length, 0);

    s.tracker.readyFails = false;
    await until(again, calledTimes(hook, 1), "hook の呼び出し");
    assert.equal(s.tracker.pull(1).draft, false);
    await processed(again, hook);
    assert.equal(hook.calls().length, 1);
  });

  it("質問や失敗で止まった run は、呼ばれない。人が ai:review を手で付けても呼ばれない", T, async (t) => {
    const { hook, s, orch } = env(t, { over: { maxRetries: 0 } });
    addIssue(s, 1, "[blocked]");
    addIssue(s, 2, "[fatal]");
    addIssue(s, 3, "[loop]");
    s.tracker.add({ number: 4, title: "手で付ける", labels: [] });
    await until(orch, () => [1, 2, 3].every((n) => ["ai:blocked", "ai:failed", "ai:loop-exceeded"].some((l) => s.tracker.labelsOf(String(n)).includes(l))), "停止");
    for (const id of ["1", "2", "3", "4"]) s.tracker.humanLabels(id, REVIEW);
    await idle(orch);
    assert.equal(hook.calls().length, 0);
  });

  it("hook を設定する前に完了していた run は、呼ばれない", T, async (t) => {
    const hook = fakeHook();
    const s = setup();
    addIssue(s, 1);
    await until(s.orch, () => completed(s, 1) && s.orch.runningCount === 0, "完了");
    // ラベルを反映できていないまま完了した run
    const fail = failReviewLabel(s);
    addIssue(s, 2);
    await until(s.orch, () => fail.count >= 1, "ラベルの更新の失敗");
    await s.orch.shutdown();
    fail.on = false;

    const log = logged(s);
    const orch = log.make({ ...s.config, hooks: { review: { command: [hook.path], timeoutMs: 60_000 } } } as typeof s.config);
    t.after(() => orch.shutdown());
    orch.recover();
    await until(orch, () => completed(s, 2), "ラベルの反映");
    await idle(orch);
    assert.equal(hook.calls().length, 0);
  });

  it("hook の設定が無ければ、何も呼ばれず、今までと同じに完了する", T, async () => {
    const s = setup();
    addIssue(s, 1);
    await until(s.orch, () => completed(s, 1) && s.orch.runningCount === 0, "完了");
    await idle(s.orch, 5);
    assert.equal(stateOf(s, 1).status, "done");
    assert.equal(s.tracker.comments.get("1")?.length, 1);
  });
});

describe("完了の hook: Draft を外せない場合", { concurrency: 4 }, () => {
  it("権限の不足で Draft を外すのをやめた後は、Draft のまま同じ形の JSON で 1 回呼ぶ。後から人が外しても呼ばない", T, async (t) => {
    const { hook, s, orch, restart } = env(t);
    s.tracker.denyReady(1);
    addIssue(s, 1);
    await until(orch, calledTimes(hook, 1), "hook の呼び出し");
    assert.ok(completed(s, 1));
    assert.equal(s.tracker.pull(1).draft, true);
    const { deliveryId, ...rest } = hook.calls()[0]!.input;
    assert.match(deliveryId, UUID);
    assert.deepEqual(rest, {
      schemaVersion: 1,
      event: "review",
      runId: "issue-1",
      repo: { owner: "o", name: "r", apiBase: "https://api.github.com" },
      issue: { number: 1 },
      branch: "ai/issue-1",
      baseBranch: "main",
      pr: { number: 1, url: "https://example.test/pull/1" },
    });
    await processed(orch, hook);
    await orch.shutdown();

    s.tracker.pull(1).draft = false;
    const again = restart();
    await idle(again);
    assert.equal(hook.calls().length, 1);
  });

  it("権限の不足が分かる応答が返るまでは、呼ばない", T, async (t) => {
    const { hook, s, orch } = env(t);
    s.tracker.denyReady(1);
    const original = s.tracker.markReadyForReview.bind(s.tracker);
    let release: (() => void) | undefined;
    s.tracker.markReadyForReview = async (number) => {
      await new Promise<void>((r) => (release = r));
      return original(number);
    };
    addIssue(s, 1);
    // tick は 1 つずつ回す。Draft の解除で止まった tick は、返らないままになる
    let ticking: Promise<unknown> = Promise.resolve();
    let busy = false;
    const deadline = Date.now() + 30_000;
    while (!release) {
      assert.ok(Date.now() < deadline, "timeout: Draft の解除");
      if (!busy) {
        busy = true;
        ticking = orch.tick().finally(() => (busy = false));
      }
      await sleep(30);
    }
    await sleep(500);
    assert.equal(hook.calls().length, 0);
    release();
    await ticking;
    await until(orch, calledTimes(hook, 1), "hook の呼び出し");
  });

  it("一時的な失敗でやり直している間は呼ばず、権限の不足でやめた後に呼ぶ", T, async (t) => {
    const { hook, s, orch } = env(t);
    s.tracker.readyFails = true;
    addIssue(s, 1);
    await until(orch, () => completed(s, 1) && s.tracker.readyCalls.length >= 2, "Draft の解除の失敗");
    await idle(orch);
    assert.equal(hook.calls().length, 0);

    s.tracker.denyReady(1);
    s.tracker.readyFails = false;
    await until(orch, calledTimes(hook, 1), "hook の呼び出し");
    await processed(orch, hook);
    assert.equal(s.tracker.pull(1).draft, true);
    assert.equal(hook.calls().length, 1);
  });

  it("Draft のまま呼んで失敗しても、再起動をはさんで同じ deliveryId で maxRetries 回までやり直す", T, async (t) => {
    const { hook, s, orch, restart, time } = env(t, { manual: true, over: { maxRetries: 1, retryBackoffMs: 60_000 } });
    s.tracker.denyReady(1);
    hook.mode("fail");
    addIssue(s, 1);
    await until(orch, calledTimes(hook, 1), "1 回目");
    await processed(orch, hook);
    await orch.shutdown();

    const again = restart();
    await idle(again);
    assert.equal(hook.calls().length, 1);
    time.ms += 60_000;
    await until(again, calledTimes(hook, 2), "2 回目");
    await processed(again, hook);
    time.ms += 24 * 60 * 60_000;
    await idle(again);
    assert.equal(hook.calls().length, 2);
    assert.equal(new Set(hook.ids()).size, 1);
  });

  it("Draft のまま呼んだ分も、やり直しを待つ間に付け直すと取りやめる", T, async (t) => {
    const { hook, s, orch, log, time } = env(t, { manual: true, over: { maxRetries: 5, retryBackoffMs: 60_000 } });
    s.tracker.denyReady(1);
    hook.mode("fail");
    addIssue(s, 1);
    await until(orch, calledTimes(hook, 1), "1 回目");
    await processed(orch, hook);
    const [old] = hook.ids();
    const before = log.about(old!).length;

    switchScenario(s, 1, "[gate]");
    time.ms += 1_000;
    s.tracker.humanLabels("1", "ai:ready");
    await until(orch, () => orch.runningCount === 1, "次の run の開始");
    time.ms += 60_000;
    await idle(orch);
    assert.equal(hook.calls().length, 1);
    assert.ok(log.about(old!).slice(before).some((l) => l.meta?.runId === "issue-1"), log.text());
  });

  it("Draft の解除をやり直している間に付け直すと、前の完了の分は呼ばず、次の完了の分だけを呼ぶ", T, async (t) => {
    const { hook, s, orch } = env(t);
    s.tracker.readyFails = true;
    addIssue(s, 1);
    await until(orch, () => completed(s, 1) && s.tracker.readyCalls.length >= 1 && orch.runningCount === 0, "Draft の解除の失敗");
    switchScenario(s, 1, "[gate]");
    await sleep(20);
    s.tracker.humanLabels("1", "ai:ready");
    await until(orch, () => orch.runningCount === 1, "次の run の開始");
    s.tracker.readyFails = false;
    await idle(orch);
    assert.equal(hook.calls().length, 0);

    release(s, 1);
    await until(orch, calledTimes(hook, 1), "次の完了");
    await processed(orch, hook);
    assert.equal(hook.calls().length, 1);
  });

  it("hook を設定する前に完了して、Draft の解除が残っていた run は、呼ばれない", T, async (t) => {
    const hook = fakeHook();
    const s = setup();
    s.tracker.readyFails = true;
    addIssue(s, 1);
    await until(s.orch, () => completed(s, 1) && s.tracker.readyCalls.length >= 1 && s.orch.runningCount === 0, "Draft の解除の失敗");
    await s.orch.shutdown();

    const log = logged(s);
    const orch = log.make({ ...s.config, hooks: { review: { command: [hook.path], timeoutMs: 60_000 } } } as typeof s.config);
    t.after(() => orch.shutdown());
    orch.recover();
    s.tracker.denyReady(1);
    s.tracker.readyFails = false;
    await idle(orch);
    assert.equal(hook.calls().length, 0);
  });
});

describe("完了の hook: 失敗とやり直し", { concurrency: 4 }, () => {
  it("失敗すると、同じ deliveryId で倍々に待ちながら maxRetries 回までやり直し、使い切ったらエラーを出して呼ばない", T, async (t) => {
    const { hook, s, orch, log, restart, time } = env(t, { manual: true, over: { maxRetries: 2, retryBackoffMs: 60_000 } });
    hook.mode("fail");
    addIssue(s, 1);
    await until(orch, calledTimes(hook, 1), "1 回目");
    await processed(orch, hook);
    const comments = s.tracker.comments.get("1")!.length;

    for (const [wait, count] of [[60_000, 2], [120_000, 3]] as const) {
      time.ms += wait - 1_000;
      await idle(orch);
      assert.equal(hook.calls().length, count - 1, `${wait}ms たつ前は呼ばない`);
      time.ms += 1_000;
      await until(orch, calledTimes(hook, count), `${count} 回目`);
      await processed(orch, hook);
    }
    assert.equal(new Set(hook.ids()).size, 1);
    assert.deepEqual(hook.calls()[2]!.input, hook.calls()[0]!.input);

    time.ms += 24 * 60 * 60_000;
    await idle(orch);
    await orch.shutdown();
    const again = restart();
    await idle(again);
    assert.equal(hook.calls().length, 3);

    const [id] = hook.ids();
    const errors = log.about(id!).filter((l) => l.level === "error");
    assert.ok(errors.length >= 1, log.text());
    assert.match(JSON.stringify(errors), /issue-1/);
    assert.match(JSON.stringify(log.about(id!)), /\b3\b/, "終了コードを出す");
    assert.ok(!log.text().includes(HOOK_OUTPUT), "コマンドの出力は載せない");

    assert.ok(completed(s, 1));
    assert.equal(stateOf(s, 1).status, "done");
    assert.equal(s.tracker.comments.get("1")!.length, comments);
  });

  it("やり直しで成功したら、それ以上呼ばない", T, async (t) => {
    const { hook, s, orch } = env(t, { over: { maxRetries: 3 } });
    hook.mode("fail");
    addIssue(s, 1);
    await until(orch, calledTimes(hook, 1), "1 回目");
    // 2 回目が起動する前に切り替えられなくても、成功した後は増えないことを確かめる
    hook.mode("ok");
    await until(orch, calledTimes(hook, 2), "2 回目");
    await processed(orch, hook);
    const count = hook.calls().length;
    await idle(orch);
    assert.equal(hook.calls().length, count);
    assert.equal(new Set(hook.ids()).size, 1);
  });

  it("起動できないコマンドは失敗として扱い、使い切ったらエラーを出す。run の結果は変えない", T, async (t) => {
    const s = setup({ hooks: { review: { command: ["/nonexistent/hook"] } }, maxRetries: 1 });
    const log = logged(s);
    const orch = log.make();
    t.after(() => orch.shutdown());
    addIssue(s, 1);
    await until(orch, () => log.logs.some((l) => l.level === "error" && l.meta?.runId === "issue-1" && "deliveryId" in l.meta), "エラーのログ");
    await idle(orch);
    assert.ok(completed(s, 1));
    assert.equal(stateOf(s, 1).status, "done");
    assert.equal(s.tracker.comments.get("1")!.length, 1);
  });

  it("時間切れは失敗として扱い、子プロセスも残さずにやり直す", T, async (t) => {
    const { hook, s, orch, log } = env(t, { hook: { timeoutMs: 1_000 }, over: { maxRetries: 1 } });
    hook.mode("hang");
    addIssue(s, 1);
    await until(orch, calledTimes(hook, 2), "2 回目");
    await until(orch, () => hook.calls().every((c) => !alive(c.pid) && !alive(c.childPid!)), "時間切れで止まる", 15_000);
    await idle(orch);
    assert.equal(hook.calls().length, 2);
    assert.equal(new Set(hook.ids()).size, 1);
    const about = JSON.stringify(log.about(hook.ids()[0]!));
    assert.match(about, /時間切れ|timeout|timed out/i);
    assert.ok(!log.text().includes(HOOK_OUTPUT));
    assert.ok(completed(s, 1));
  });

  it("やり直しを待つ間に再起動しても、時刻が来たら同じ deliveryId で呼び、回数も引き継ぐ", T, async (t) => {
    const { hook, s, orch, restart, time } = env(t, { manual: true, over: { maxRetries: 1, retryBackoffMs: 60_000 } });
    hook.mode("fail");
    addIssue(s, 1);
    await until(orch, calledTimes(hook, 1), "1 回目");
    await processed(orch, hook);
    await orch.shutdown();

    const second = restart();
    await idle(second);
    assert.equal(hook.calls().length, 1, "待つ時間は再起動しても変わらない");
    time.ms += 60_000;
    await until(second, calledTimes(hook, 2), "2 回目");
    await processed(second, hook);
    await second.shutdown();

    const third = restart();
    time.ms += 24 * 60 * 60_000;
    await idle(third);
    assert.equal(hook.calls().length, 2);
    assert.equal(new Set(hook.ids()).size, 1);
  });

  it("やり直しを待つ間に設定から hook を消すと、呼ばずに取りやめてログに残し、戻しても呼ばない", T, async (t) => {
    const { hook, s, orch, log, restart, time } = env(t, { manual: true, over: { maxRetries: 3, retryBackoffMs: 60_000 } });
    hook.mode("fail");
    addIssue(s, 1);
    await until(orch, calledTimes(hook, 1), "1 回目");
    await processed(orch, hook);
    await orch.shutdown();
    const [id] = hook.ids();
    const before = log.about(id!).length;

    const { hooks: _, ...without } = s.config as typeof s.config & { hooks?: unknown };
    const second = restart(without as typeof s.config);
    time.ms += 60_000;
    await idle(second);
    assert.equal(hook.calls().length, 1);
    const added = log.about(id!).slice(before);
    assert.ok(added.some((l) => l.meta?.runId === "issue-1"), `取りやめたことを runId と deliveryId で残す:\n${log.text()}`);
    await second.shutdown();

    const third = restart();
    time.ms += 24 * 60 * 60_000;
    await idle(third);
    assert.equal(hook.calls().length, 1);
  });
});

describe("完了の hook: ほかの処理と終了", { concurrency: 4 }, () => {
  it("コマンドが終わらなくても tick は返り、ほかの run が進む", T, async (t) => {
    const { hook, s, orch } = env(t, { hook: { timeoutMs: 600_000 }, over: { concurrency: 1 } });
    hook.mode("hang");
    addIssue(s, 1);
    await until(orch, calledTimes(hook, 1), "hook の呼び出し");
    addIssue(s, 2);
    await until(orch, () => completed(s, 2), "ほかの run の完了");
    assert.ok(alive(hook.calls()[0]!.pid));
  });

  it("shutdown は子プロセスも止め、次の起動で同じ deliveryId でやり直す", T, async (t) => {
    const { hook, s, orch, restart } = env(t, { hook: { timeoutMs: 600_000 }, over: { maxRetries: 0 } });
    hook.mode("hang");
    addIssue(s, 1);
    await until(orch, calledTimes(hook, 1), "hook の呼び出し");
    await orch.shutdown();
    const [first] = hook.calls();
    await waitFor(() => !alive(first!.pid) && !alive(first!.childPid!), "子プロセスの終了", 5_000);

    hook.mode("ok");
    const again = restart();
    await until(again, calledTimes(hook, 2), "やり直し");
    assert.equal(hook.ids()[1], hook.ids()[0]);
    await processed(again, hook);
    assert.equal(hook.calls().length, 2);
  });
});

describe("完了の hook: 閉じた issue の保持期間", { concurrency: 4 }, () => {
  const DAY = 24 * 60 * 60_000;
  const retention = { runsRetentionDays: 1, sandbox: { cleanIntervalMs: 1 }, retryBackoffMs: 10 * DAY };

  it("まだ成功していない呼び出しがある run は、止まっている間に保持期間を過ぎても消さず、成功した後に消す", T, async (t) => {
    const { hook, s, orch, restart, time } = env(t, { manual: true, over: { ...retention, maxRetries: 3 } });
    hook.mode("fail");
    addIssue(s, 1);
    await until(orch, calledTimes(hook, 1), "1 回目");
    await processed(orch, hook);
    await orch.shutdown();
    s.tracker.close("1");

    time.ms += 5 * DAY;
    const second = restart();
    await idle(second, 5);
    assert.equal(hook.calls().length, 1);
    assert.ok(existsSync(dirOf(s, 1)), "やり直しの時刻の前に消さない");

    time.ms += 5 * DAY;
    await until(second, calledTimes(hook, 2), "2 回目");
    time.ms += DAY;
    await processed(second, hook);
    assert.ok(existsSync(dirOf(s, 1)), "実行中にも、失敗した後にも消さない");

    hook.mode("ok");
    time.ms += 20 * DAY;
    await until(second, calledTimes(hook, 3), "3 回目");
    assert.equal(new Set(hook.ids()).size, 1);
    await until(second, () => ((time.ms += DAY), !existsSync(dirOf(s, 1))), "成功した後に消す");
    assert.equal(hook.calls().length, 3);
  });

  it("Draft を外せないまま保持期間を過ぎた run は消し、呼ばなかったことを runId と deliveryId でログに残す", T, async (t) => {
    const { hook, s, orch, log, time } = env(t, { manual: true, over: retention });
    s.tracker.readyFails = true;
    addIssue(s, 1);
    await until(orch, () => completed(s, 1) && s.tracker.readyCalls.length >= 1 && orch.runningCount === 0, "Draft の解除の失敗");
    const { id } = (stateOf(s, 1) as unknown as { reviewHook: { id: string } }).reviewHook;
    s.tracker.close("1");
    await until(orch, () => ((time.ms += DAY), !existsSync(dirOf(s, 1))), "run の削除");
    await idle(orch, 5);
    assert.equal(hook.calls().length, 0);
    assert.ok(log.about(id).some((l) => l.level === "warn" && l.meta?.runId === "issue-1"), log.text());
  });
});

describe("完了の hook: ai:ready の付け直し", { concurrency: 4 }, () => {
  it("付け直してもう一度完了すると、新しい deliveryId で呼ぶ", T, async (t) => {
    const { hook, s, orch } = env(t);
    addIssue(s, 1);
    await until(orch, calledTimes(hook, 1), "1 回目の完了");
    await processed(orch, hook);
    await sleep(20);
    s.tracker.humanLabels("1", "ai:ready");
    await until(orch, calledTimes(hook, 2), "2 回目の完了");
    await processed(orch, hook);
    const ids = hook.ids();
    assert.equal(ids.length, 2);
    assert.notEqual(ids[0], ids[1]);
  });

  it("まだ呼んでいない間に付け直すと、前の完了の分は呼ばない", T, async (t) => {
    const { hook, s, orch } = env(t);
    const fail = failReviewLabel(s);
    addIssue(s, 1);
    await until(orch, () => fail.count >= 1 && orch.runningCount === 0, "ラベルの更新の失敗");
    switchScenario(s, 1, "[gate]");
    await sleep(20);
    s.tracker.humanLabels("1", "ai:ready");
    await until(orch, () => orch.runningCount === 1, "次の run の開始");
    fail.on = false;
    await idle(orch);
    assert.equal(hook.calls().length, 0);

    release(s, 1);
    await until(orch, calledTimes(hook, 1), "次の完了");
    await processed(orch, hook);
    assert.equal(hook.calls().length, 1);
  });

  it("やり直しを待つ間に付け直すと、取りやめてログに残し、再起動しても前の分は呼ばない", T, async (t) => {
    const { hook, s, orch, log, restart, time } = env(t, { manual: true, over: { maxRetries: 5, retryBackoffMs: 60_000 } });
    hook.mode("fail");
    addIssue(s, 1);
    await until(orch, calledTimes(hook, 1), "1 回目");
    await processed(orch, hook);
    const [old] = hook.ids();
    const before = log.about(old!).length;

    hook.mode("ok");
    switchScenario(s, 1, "[gate]");
    time.ms += 1_000;
    s.tracker.humanLabels("1", "ai:ready");
    await until(orch, () => orch.runningCount === 1, "次の run の開始");
    time.ms += 60_000;
    await idle(orch);
    assert.equal(hook.calls().length, 1);
    assert.ok(log.about(old!).slice(before).some((l) => l.meta?.runId === "issue-1"), log.text());
    await orch.shutdown();

    const again = restart();
    time.ms += 24 * 60 * 60_000;
    release(s, 1);
    await until(again, calledTimes(hook, 2), "次の完了");
    await processed(again, hook);
    assert.equal(hook.calls().length, 2);
    assert.notEqual(hook.ids()[1], old);
  });

  it("実行中に付け直すと、コマンドは止めず、失敗してもやり直さない。次の完了の分は別に扱う", T, async (t) => {
    const { hook, s, orch } = env(t, { hook: { timeoutMs: 600_000 }, over: { maxRetries: 3 } });
    hook.mode("gate");
    addIssue(s, 1);
    await until(orch, calledTimes(hook, 1), "1 回目の完了");
    const [first] = hook.calls();
    const old = first!.input.deliveryId as string;
    await sleep(20);
    s.tracker.humanLabels("1", "ai:ready");
    await until(orch, () => s.tracker.comments.get("1")?.length === 2 && completed(s, 1), "2 回目の完了");
    await idle(orch, 5);
    assert.ok(alive(first!.pid), "実行中のコマンドは止めない");

    hook.release(old, 3);
    await until(orch, () => hook.ids().some((id) => id !== old), "次の完了の分");
    const next = hook.ids().find((id) => id !== old)!;
    // 前の結果で、次の分を上書きしない。次の分の失敗は、次の分としてやり直す
    hook.release(next, 3);
    await until(orch, () => hook.ids().filter((id) => id === next).length === 2, "次の分のやり直し");
    hook.release(next, 0);
    await processed(orch, hook);
    await idle(orch);
    assert.deepEqual(hook.ids(), [old, next, next]);
  });

  it("実行中に付け直した後で終了して止めたコマンドは、次の起動でやり直さない", T, async (t) => {
    const { hook, s, orch, restart } = env(t, { hook: { timeoutMs: 600_000 }, over: { maxRetries: 3 } });
    hook.mode("hang");
    addIssue(s, 1);
    await until(orch, calledTimes(hook, 1), "1 回目の完了");
    const [old] = hook.ids();
    hook.mode("ok");
    switchScenario(s, 1, "[gate]");
    await sleep(20);
    s.tracker.humanLabels("1", "ai:ready");
    await until(orch, () => orch.runningCount === 1, "次の run の開始");
    await orch.shutdown();

    const again = restart();
    release(s, 1);
    await until(again, calledTimes(hook, 2), "次の完了");
    await processed(again, hook);
    await idle(again);
    assert.equal(hook.calls().length, 2);
    assert.notEqual(hook.ids()[1], old);
  });
});

/** [gate] の偽 sandbox を完了させる */
function release(s: Setup, n: number) {
  writeFileSync(join(dirOf(s, n), "out", "release"), "");
}
