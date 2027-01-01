import assert from "node:assert/strict";
import { mkdirSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import type { LogLevel } from "../src/orchestrator/ports.js";
import { saveState } from "../src/orchestrator/state.js";
import { T, attemptsOf, body, completionOf, dirOf, lastStop, reply, settle, setup, sleep, stateOf, switchScenario, type Setup } from "./helpers.js";

/* 完了した run の PR の Draft を外す（docs/specs/issue-192.md） */

/** ログを集めるオーケストレーター */
function logged(s: Setup) {
  const logs: { level: LogLevel; text: string }[] = [];
  let shutdowns = 0;
  const make = () =>
    new Orchestrator({
      config: s.config,
      tracker: s.tracker,
      proposer: s.proposer,
      git: s.git,
      runner: s.runner,
      log: (level, message, meta) => logs.push({ level, text: `${message} ${JSON.stringify(meta ?? {})}` }),
      onPermissionDenied: () => shutdowns++,
    });
  return { orch: make(), make, logs, shutdowns: () => shutdowns, errors: () => logs.filter((l) => l.level === "error") };
}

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

/** 静かになった後も、何回か tick を回す（やり直しは、件数に数えないことがある） */
async function quiet(orch: Orchestrator) {
  await settle(orch);
  for (let i = 0; i < 3; i++) await orch.tick();
}

const callsFor = (s: Setup, n: number) => s.tracker.readyCalls.filter((c) => c.number === n);

/** Draft を外せないまま、run の完了を処理し終える */
async function finishWithDraft(s: Setup, orch: Orchestrator, n: number) {
  s.tracker.readyFails = true;
  await orch.tick();
  await until(orch, () => orch.runningCount === 0, "run の完了");
  assert.equal(s.tracker.pull(n).draft, true);
  assert.ok(callsFor(s, n).length >= 1, "完了の処理で、外そうとしている");
}

describe("完了した run の PR の Draft を外す", { concurrency: 4 }, () => {
  it("ai:review を付けた後に、その run の PR の Draft を 1 回だけ外す。再起動しても繰り返さない", T, async () => {
    const s = setup();
    add(s, 1);
    await quiet(s.orch);
    assert.equal(s.tracker.pull(1).draft, false);
    assert.deepEqual(s.tracker.readyCalls, [{ number: 1, labels: ["ai:review"] }]);

    const orch = s.make();
    orch.recover();
    await quiet(orch);
    assert.equal(s.tracker.readyCalls.length, 1);
  });

  it("外すのは、status.json にある番号の PR（issue の番号ではない）", T, async () => {
    const s = setup();
    add(s, 2, "[other_pr]");
    await quiet(s.orch);
    assert.deepEqual(s.tracker.readyCalls.map((c) => c.number), [1002]);
    assert.equal(s.tracker.pull(1002).draft, false);
  });

  it("PR の番号を取得できていない run では何もせず、エラーにもしない", T, async () => {
    const s = setup();
    const l = logged(s);
    add(s, 3, "[no_pr]");
    await quiet(l.orch);
    assert.deepEqual(s.tracker.labelsOf("3"), ["ai:review"]);
    assert.deepEqual(s.tracker.readyCalls, []);
    assert.deepEqual(l.errors(), []);
  });

  for (const restart of [false, true]) {
    it(`ラベルの更新に失敗した間は外さず、付けられた後に外す${restart ? "（間に再起動）" : ""}`, T, async () => {
      const s = setup();
      add(s, 4);
      await s.orch.tick();
      s.tracker.failNext("setLabels", 1_000);
      await until(s.orch, () => s.orch.runningCount === 0, "run の完了");
      for (let i = 0; i < 3; i++) await s.orch.tick();
      assert.deepEqual(s.tracker.readyCalls, []);

      const orch = restart ? s.make() : s.orch;
      if (restart) orch.recover();
      s.tracker.failNext("setLabels", 0);
      await quiet(orch);
      assert.equal(s.tracker.pull(4).draft, false);
      assert.deepEqual(s.tracker.readyCalls, [{ number: 4, labels: ["ai:review"] }]);
    });
  }

  for (const restart of [false, true]) {
    it(`一時的な失敗では${restart ? "、再起動しても続きから" : "次の tick で"}やり直して外す`, T, async () => {
      const s = setup();
      add(s, 5);
      await finishWithDraft(s, s.orch, 5);
      // 失敗しても、ラベルと完了のコメントは付く
      assert.deepEqual(s.tracker.labelsOf("5"), ["ai:review"]);
      assert.equal(s.tracker.comments.get("5")!.length, 1);

      const orch = restart ? s.make() : s.orch;
      if (restart) orch.recover();
      for (let i = 0; i < 3; i++) {
        const before = callsFor(s, 5).length;
        await orch.tick();
        assert.equal(callsFor(s, 5).length, before + 1, "tick ごとに 1 回やり直す");
      }
      s.tracker.readyFails = false;
      await orch.tick();
      assert.equal(s.tracker.pull(5).draft, false);

      const after = callsFor(s, 5).length;
      await quiet(orch);
      const again = s.make();
      again.recover();
      await quiet(again);
      assert.equal(callsFor(s, 5).length, after, "外した後は繰り返さない");
      assert.equal(s.tracker.comments.get("5")!.length, 1);
      assert.equal(stateOf(s, 5).status, "done");
      assert.equal(attemptsOf(s, 5), 1);
    });
  }

  it("完了のコメントの投稿に失敗しても、Draft は外す", T, async () => {
    const s = setup();
    add(s, 6);
    await s.orch.tick();
    s.tracker.failNext("addComment", 1);
    await quiet(s.orch);
    assert.equal(s.tracker.pull(6).draft, false);
    assert.equal(s.tracker.comments.get("6")!.length, 1);
  });

  for (const restart of [false, true]) {
    it(`権限の不足では、エラーのログを 1 回出してやめ、ほかの run は動き続ける${restart ? "（再起動しても繰り返さない）" : ""}`, T, async () => {
      const s = setup();
      const l = logged(s);
      add(s, 7, "[other_pr]");
      s.tracker.denyReady(1007);
      await quiet(l.orch);

      let orch = l.orch;
      if (restart) {
        orch = l.make();
        orch.recover();
      }
      add(s, 8);
      await quiet(orch);

      assert.equal(callsFor(s, 1007).length, 1, "やり直さない");
      assert.equal(s.tracker.pull(1007).draft, true);
      assert.equal(s.tracker.pull(8).draft, false);
      assert.deepEqual([s.tracker.labelsOf("7"), s.tracker.labelsOf("8")], [["ai:review"], ["ai:review"]]);
      assert.equal(s.tracker.comments.get("7")!.length, 1);
      assert.match(s.tracker.lastComment("7")!.body, /PRを作成しました/);
      assert.equal(stateOf(s, 7).status, "done");
      assert.equal(l.shutdowns(), 0, "snpa start は終えない");
      const errors = l.errors();
      assert.equal(errors.length, 1, JSON.stringify(errors));
      assert.match(errors[0]!.text, /Pull requests と Contents の両方に Read and write/);
      assert.match(errors[0]!.text, /1007/, "対象の PR");
    });
  }

  for (const [name, n, title] of [
    ["質問", 10, "[blocked]"],
    ["ループの上限", 11, "[loop]"],
    ["失敗", 12, "[fatal]"],
    ["中断", 13, "[cancelled]"],
  ] as const) {
    it(`一度外した PR を人が Draft に戻し、次の run が${name}で止まったら、Draft のまま`, T, async () => {
      const s = setup();
      add(s, n);
      await quiet(s.orch);
      assert.equal(s.tracker.pull(n).draft, false);

      s.tracker.pull(n).draft = true;
      switchScenario(s, n, title);
      s.tracker.humanLabels(String(n), "ai:ready");
      await quiet(s.orch);
      assert.equal(attemptsOf(s, n), 2);
      assert.equal(s.tracker.pull(n).draft, true);
      assert.equal(callsFor(s, n).length, 1);

      // 人が ai:review を手で付けても、何もしない
      s.tracker.humanLabels(String(n), "ai:review");
      await quiet(s.orch);
      assert.equal(callsFor(s, n).length, 1);
    });
  }

  it("人が Draft に戻した PR は、そのままにし、もう一度完了したら外す", T, async () => {
    const s = setup();
    add(s, 14);
    await quiet(s.orch);
    s.tracker.pull(14).draft = true;
    await quiet(s.orch);
    assert.equal(s.tracker.pull(14).draft, true);

    s.tracker.humanLabels("14", "ai:ready");
    await quiet(s.orch);
    assert.equal(attemptsOf(s, 14), 2);
    assert.equal(s.tracker.pull(14).draft, false);
    assert.equal(callsFor(s, 14).length, 2);
  });

  it("質問に回答して完了したら、Draft を外す", T, async () => {
    const s = setup();
    add(s, 15, "[blocked]");
    await quiet(s.orch);
    assert.deepEqual(s.tracker.readyCalls, []);
    reply(s, 15);
    await quiet(s.orch);
    assert.equal(s.tracker.pull(15).draft, false);
  });

  it("外し終わる前に ai:ready を付け直すと、前の完了の分では外さず、次の完了で外す", T, async () => {
    const s = setup();
    add(s, 16);
    await finishWithDraft(s, s.orch, 16);
    switchScenario(s, 16, "[gate]");
    s.tracker.humanLabels("16", "ai:ready");
    s.tracker.readyFails = false;
    const before = callsFor(s, 16).length;
    await until(s.orch, () => s.orch.runningCount === 1, "次の run の開始");
    for (let i = 0; i < 3; i++) await s.orch.tick();
    assert.equal(callsFor(s, 16).length, before);
    assert.equal(s.tracker.pull(16).draft, true);

    writeFileSync(join(dirOf(s, 16), "out", "release"), "");
    await quiet(s.orch);
    assert.equal(s.tracker.pull(16).draft, false);
    assert.equal(callsFor(s, 16).length, before + 1);
  });

  it("ai:ready を付け直し、次の run が止まったら、前の完了の分は再起動しても外さない", T, async () => {
    const s = setup();
    add(s, 17);
    await finishWithDraft(s, s.orch, 17);
    switchScenario(s, 17, "[cancelled]");
    s.tracker.humanLabels("17", "ai:ready");
    s.tracker.readyFails = false;
    const before = callsFor(s, 17).length;
    await quiet(s.orch);
    const orch = s.make();
    orch.recover();
    await quiet(orch);
    assert.equal(attemptsOf(s, 17), 2);
    assert.equal(callsFor(s, 17).length, before);
    assert.equal(s.tracker.pull(17).draft, true);
  });

  it("ai:ready を付け直し、着手の記録に失敗して止まったら、前の完了の分は再起動しても外さない", T, async () => {
    // 着手の保存だけを失敗させ、停止を記録するときには書けるように戻す（一時的なディスクの空き不足の想定）
    let blocked = "";
    let nowCalls = 0;
    const now = () => {
      // ブランチの同期の後、1 回目は着手の記録、2 回目は停止の記録
      if (blocked && ++nowCalls === 2) {
        rmdirSync(blocked);
        blocked = "";
      }
      return new Date();
    };
    const s = setup({ maxRetries: 0 }, { now });
    add(s, 21);
    await finishWithDraft(s, s.orch, 21);
    assert.equal(completionOf(s, 21)?.ready, 21);

    const sync = s.git.syncBranch.bind(s.git);
    s.git.syncBranch = async (workdir, branch) => {
      await sync(workdir, branch);
      const tmp = join(dirOf(s, 21), "state.json.tmp");
      mkdirSync(tmp);
      blocked = tmp;
    };
    s.tracker.humanLabels("21", "ai:ready");
    s.tracker.failNext("getIssue", 1); // Draft のやり直しの前に、付け直しに気づけない
    s.tracker.readyFails = false;
    const before = callsFor(s, 21).length;
    await quiet(s.orch);
    assert.match(lastStop(s, 21).message, /EISDIR/);
    assert.deepEqual(s.tracker.labelsOf("21"), ["ai:needs-human"]);
    assert.equal(stateOf(s, 21).status, "waiting_human");

    const orch = s.make();
    orch.recover();
    await quiet(orch);
    assert.equal(attemptsOf(s, 21), 1);
    assert.equal(callsFor(s, 21).length, before);
    assert.equal(s.tracker.pull(21).draft, true);
  });

  it("空きが無く次の run がまだ始まっていなくても、ai:ready を付け直した分は外さない", T, async () => {
    const s = setup({ concurrency: 1 });
    add(s, 18);
    await finishWithDraft(s, s.orch, 18);
    add(s, 19, "[gate]");
    await until(s.orch, () => s.orch.runningCount === 1, "ほかの run の開始");
    s.tracker.humanLabels("18", "ai:ready");
    s.tracker.readyFails = false;
    const before = callsFor(s, 18).length;
    for (let i = 0; i < 3; i++) await s.orch.tick();
    assert.equal(callsFor(s, 18).length, before);
    assert.equal(s.tracker.pull(18).draft, true);

    writeFileSync(join(dirOf(s, 19), "out", "release"), "");
    await quiet(s.orch);
    assert.equal(s.tracker.pull(19).draft, false);
    assert.equal(s.tracker.pull(18).draft, false, "次の run の完了で外す");
  });

  /** 実行中に ai:ready を付けてから完了させる。完了した後の getIssue は、外したはずの ai:ready をまだ返す */
  async function finishWithStaleReady(s: Setup, orch: Orchestrator, n: number) {
    add(s, n, "[gate]");
    await until(orch, () => orch.runningCount === 1, "run の開始");
    await until(orch, () => !s.tracker.labelsOf(String(n)).includes("ai:ready"), "着手のラベルの反映");
    s.tracker.humanLabels(String(n), "ai:ready");
    const getIssue = s.tracker.getIssue.bind(s.tracker);
    s.tracker.getIssue = async (id) => {
      const issue = await getIssue(id);
      return issue.labels.includes("ai:review") ? { ...issue, labels: [...issue.labels, "ai:ready"] } : issue;
    };
    writeFileSync(join(dirOf(s, n), "out", "release"), "");
    await until(orch, () => orch.runningCount === 0, "run の完了");
  }

  it("実行中に付いた ai:ready を外した直後に、GitHub が古いラベルを返しても、Draft を外す", T, async () => {
    const s = setup();
    await finishWithStaleReady(s, s.orch, 22);
    await quiet(s.orch);
    assert.deepEqual(s.tracker.labelsOf("22"), ["ai:review"]);
    assert.equal(attemptsOf(s, 22), 1);
    assert.equal(s.tracker.pull(22).draft, false);
    assert.equal(completionOf(s, 22), undefined);
  });

  for (const restart of [false, true]) {
    it(`ai:ready が付いた時刻を取得できなければ、取りやめずに、${restart ? "再起動した後" : "次の tick "}で決める`, T, async () => {
      const s = setup();
      s.tracker.failNext("labeledAt", 1_000);
      await finishWithStaleReady(s, s.orch, 23);
      assert.equal(s.tracker.pull(23).draft, true);
      assert.equal(completionOf(s, 23)?.ready, 23);

      const orch = restart ? s.make() : s.orch;
      if (restart) orch.recover();
      s.tracker.failNext("labeledAt", 0);
      await quiet(orch);
      assert.equal(s.tracker.pull(23).draft, false);
    });
  }

  it("ai:ready の付け直しで Draft の解除を取りやめたら、対象の PR をログに出す", T, async () => {
    const s = setup({ concurrency: 1 });
    const l = logged(s);
    add(s, 24);
    await finishWithDraft(s, l.orch, 24);
    add(s, 25, "[gate]"); // 次の run が着手できないように、枠を埋める
    await until(l.orch, () => l.orch.runningCount === 1, "ほかの run の開始");
    s.tracker.humanLabels("24", "ai:ready");
    await l.orch.tick();
    await l.orch.tick();
    const cancelled = l.logs.filter((x) => x.level === "info" && /Draft の解除を取りやめ/.test(x.text));
    assert.equal(cancelled.length, 1);
    assert.match(cancelled[0]!.text, /PR #24 /);
    assert.equal(s.tracker.pull(24).draft, true);

    writeFileSync(join(dirOf(s, 25), "out", "release"), "");
    s.tracker.readyFails = false;
    await quiet(l.orch);
  });

  it("項目の無い以前の版の state.json も読め、既に完了している run の PR は変えない", T, async () => {
    const s = setup();
    add(s, 20);
    await quiet(s.orch);
    s.tracker.pull(20).draft = true;
    s.tracker.readyCalls = [];
    const { runId, issueId, issueNumber, branch, baseSha, specPath, stack } = stateOf(s, 20);
    saveState(s.config.runsRoot, { runId, issueId, issueNumber, branch, baseSha, specPath, stack, status: "done", round: 0, retries: 0, loopStart: 0, resolutions: [], needsClean: false });

    const l = logged(s);
    l.orch.recover();
    await quiet(l.orch);
    assert.deepEqual(s.tracker.readyCalls, []);
    assert.deepEqual(l.errors(), []);
  });
});
