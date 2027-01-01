import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { readStops } from "@snpa/common";
import { T, attemptsOf, body, clock, dirOf, lastStop, reply, settle, setup, sh, sleep, stateOf, type Setup } from "./helpers.js";

/* 実行中の run を、人が GitHub の操作で 1 件だけ止める（docs/stop-run.md） */

const id = "1";
const signals = {
  "ai:running を外す": (s: Setup) => s.tracker.humanUnlabels(id, "ai:running"),
  "ai:needs-human を付ける": (s: Setup) => s.tracker.humanLabels(id, "ai:needs-human"),
  "issue を閉じる": (s: Setup) => s.tracker.close(id),
};

/** 居座る run を起動し、動き出すまで待つ */
async function started(title = "[stop]", over: Record<string, unknown> = {}) {
  const c = clock();
  // 合図の後に結果を書き終える前に SIGKILL されると、重なった結果を確かめられない。猶予は本番の既定値にする
  const s = setup({ sandbox: { killGraceMs: 10_000 }, ...over }, { now: c.now });
  s.tracker.add({ number: 1, title, body, labels: ["ai:ready"] });
  await s.orch.tick();
  const deadline = Date.now() + 30_000;
  while (!existsSync(join(dirOf(s, 1), "out", "lifecycle.log"))) {
    if (Date.now() > deadline) throw new Error("起動しません");
    await sleep(30);
  }
  /** 2 回の確認を済ませ、終わりの処理まで進める */
  const confirm = async () => {
    await s.orch.tick();
    c.ms += 10_000;
    await settle(s.orch);
  };
  return { s, c, confirm };
}
/** まだ動いていて、止める指示も出ていないこと */
async function stillRunning(s: Setup) {
  await sleep(300);
  await s.orch.tick();
  assert.equal(s.orch.runningCount, 1);
  assert.deepEqual(readStops(dirOf(s, 1)), []);
}

describe("実行中の run を 1 件だけ止める", { concurrency: 3 }, () => {
  for (const [name, signal] of Object.entries(signals)) {
    const closes = name === "issue を閉じる";
    it(`${name}と止まり、ほかの run は最後まで進む`, T, async () => {
      const { s, c } = await started();
      signal(s);
      s.tracker.add({ number: 2, title: "[ok]", body, labels: ["ai:ready"] });
      await s.orch.tick();
      c.ms += 9_999;
      await s.orch.tick();
      stillRunningOne(s);
      c.ms += 1;
      await settle(s.orch);
      assert.deepEqual([s.tracker.labelsOf(id), s.tracker.labelsOf("2")], [closes ? [] : ["ai:needs-human"], ["ai:review"]]);
      assert.equal(stateOf(s, 1).status, closes ? "done" : "waiting_human");
      assert.equal(attemptsOf(s, 1), 1, "自動では再試行しない");
      if (closes) return assert.deepEqual(readStops(dirOf(s, 1)), []);
      const stop = lastStop(s, 1);
      assert.deepEqual([stop.kind, stop.allowedActions], ["needs_human", ["resume", "abort"]]);
      assert.match(stop.message, name.startsWith("ai:running") ? /ai:running.*外された/ : /ai:needs-human.*付けられた/);
      assert.match(s.tracker.lastComment(id)!.body, /処理が止まり/);
      assert.equal(s.remoteFile("ai/issue-1", "partial.txt"), "途中\n", "途中のコミットを push する");
    });
  }

  it("古い応答が 1 回あっただけでは止めず、数え直す", T, async () => {
    const { s, c } = await started();
    s.tracker.humanUnlabels(id, "ai:running");
    await s.orch.tick();
    s.tracker.humanLabels(id, "ai:running");
    c.ms += 10_000;
    await s.orch.tick();
    s.tracker.humanUnlabels(id, "ai:running");
    c.ms += 10_000;
    await s.orch.tick();
    await stillRunning(s);
    await s.orch.shutdown();
  });

  it("一覧だけが古いときと、GitHub から取得できないときは止めない", T, async () => {
    const { s, c } = await started();
    const list = s.tracker.listByLabel.bind(s.tracker);
    s.tracker.listByLabel = async (l) => (l === "ai:running" ? [] : list(l));
    await s.orch.tick();
    c.ms += 10_000;
    await s.orch.tick();
    await stillRunning(s);
    s.tracker.listByLabel = async (l) => {
      if (l === "ai:running") throw new Error("list failed");
      return list(l);
    };
    s.tracker.humanUnlabels(id, "ai:running");
    for (let i = 0; i < 3; i++, c.ms += 10_000) await s.orch.tick();
    s.tracker.listByLabel = list;
    for (let i = 0; i < 3; i++, c.ms += 10_000) {
      s.tracker.failNext("getIssue", 1);
      await s.orch.tick();
    }
    s.tracker.failNext("getIssue", 0);
    assert.equal(s.orch.runningCount, 1);
    await s.orch.shutdown();
  });

  it("ai:running をまだ付けられていない間は、付いていなくても止めない", T, async () => {
    const c = clock();
    const s = setup({}, { now: c.now });
    s.tracker.add({ number: 1, title: "[stop]", body, labels: ["ai:ready"] });
    s.tracker.failNext("setLabels", 4);
    for (let i = 0; i < 4; i++, c.ms += 10_000) await s.orch.tick();
    assert.deepEqual(s.tracker.labelsOf(id), ["ai:ready"]);
    await stillRunning(s);
    assert.deepEqual(s.tracker.labelsOf(id), ["ai:running"]);
    await s.orch.shutdown();
  });

  it("止めた後に人が指示書を push しても resume でき、abort と ai:ready の付け直しもできる", T, async () => {
    for (const how of ["resume", "abort", "ready"] as const) {
      const { s, confirm } = await started();
      s.tracker.humanUnlabels(id, "ai:running");
      await confirm();
      if (how === "abort") {
        reply(s, 1, { action: "abort" });
        await settle(s.orch);
        assert.deepEqual([s.tracker.labelsOf(id), stateOf(s, 1).status], [[], "done"]);
        continue;
      }
      const w = join(s.root, "human");
      sh(s.root, "clone", "-q", "-b", "ai/issue-1", s.config.repo.cloneUrl, w);
      writeFileSync(join(w, "docs/spec/x.md"), "# 直した仕様\n");
      sh(w, "-c", "user.name=h", "-c", "user.email=h@h", "commit", "-qam", "仕様を直す");
      sh(w, "push", "-q");
      if (how === "resume") reply(s, 1);
      else s.tracker.humanLabels(id, "ai:ready");
      await settle(s.orch);
      assert.deepEqual(s.tracker.labelsOf(id), ["ai:review"], how);
      assert.match(s.remoteLog("ai/issue-1"), /仕様を直す[^]*途中までの作業/);
    }
  });

  it("push に失敗しても停止を記録し、そのことを書く", T, async () => {
    const { s, confirm } = await started();
    s.git.failPush = 1;
    s.tracker.humanUnlabels(id, "ai:running");
    await confirm();
    assert.match(lastStop(s, 1).message, /push できませんでした.*push failed/);
    assert.match(lastStop(s, 1).message, /ai:ready/, "付け直すとどうなるかも書く");
    assert.match(lastStop(s, 1).message, /外れ/);
    assert.deepEqual(s.tracker.labelsOf(id), ["ai:needs-human"]);
  });

  it("止める指示と結果が重なったら、成功と質問は優先し、失敗は再試行しない", T, async () => {
    for (const [title, signal, labels, kind] of [
      ["[stop_ok]", "ai:running を外す", ["ai:review"], null],
      ["[stop_ok]", "issue を閉じる", ["ai:review"], null],
      ["[stop_blocked]", "ai:running を外す", ["ai:blocked"], "blocked"],
      ["[stop_blocked]", "issue を閉じる", [], null],
      ["[stop_fail]", "ai:running を外す", ["ai:needs-human"], "needs_human"],
      ["[stop_fail]", "issue を閉じる", [], null],
    ] as const) {
      const { s, confirm } = await started(title);
      signals[signal](s);
      await confirm();
      assert.deepEqual([s.tracker.labelsOf(id), attemptsOf(s, 1), readStops(dirOf(s, 1)).length], [labels, 1, kind ? 1 : 0], `${title} ${signal}`);
      if (kind) assert.equal(lastStop(s, 1).kind, kind);
    }
  });

  it("止める途中でオーケストレーターが落ちても、次の起動で止まったままにする", T, async () => {
    for (const [name, signal] of Object.entries(signals)) {
      const { s, c } = await started();
      signal(s);
      await s.orch.tick();
      c.ms += 10_000;
      await s.orch.tick();
      await s.orch.shutdown(); // 終了は待つが、結果は処理しない
      assert.equal(stateOf(s, 1).status, "running");
      const next = s.make();
      next.recover();
      await settle(next);
      assert.deepEqual([s.tracker.labelsOf(id), attemptsOf(s, 1)], [name === "issue を閉じる" ? [] : ["ai:needs-human"], 1], name);
    }
  });

  it("再試行を待つ間に ai:running を外したら、再開しない", T, async () => {
    const c = clock();
    const s = setup({ retryBackoffMs: 60_000 }, { now: c.now });
    s.tracker.add({ number: 1, title: "[flaky]", body, labels: ["ai:ready"] });
    await s.orch.tick();
    while (stateOf(s, 1).status !== "retry_wait") {
      await sleep(30);
      await s.orch.tick();
    }
    s.tracker.humanUnlabels(id, "ai:running");
    c.ms += 60_000;
    await settle(s.orch);
    assert.deepEqual([s.tracker.labelsOf(id), attemptsOf(s, 1), lastStop(s, 1).kind], [["ai:needs-human"], 1, "needs_human"]);
  });
});

/** issue 1 がまだ動いていること。issue 2 は終わっていてもよい */
function stillRunningOne(s: Setup) {
  assert.equal(stateOf(s, 1).status, "running");
  assert.ok(existsSync(join(dirOf(s, 1), "out", "sandbox.pid")));
}
