import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { Orchestrator, type Deps } from "../src/orchestrator/orchestrator.js";
import { Slots, type SlotQueue } from "../src/orchestrator/slots.js";
import { T, attemptsOf, body, clock, closings, dirOf, receiptOf, reply, setup, sleep, stateOf, type Setup } from "./helpers.js";

/* `snpa start --all` の全体の枠（docs/specs/issue-206.md） */

const must = (q: SlotQueue): (() => void) => {
  const release = q.reserve();
  assert.ok(release, "枠を予約できる");
  return release;
};

describe("全体の枠", () => {
  it("合計が上限を超える予約はできず、返せばまた予約できる", () => {
    const slots = new Slots(2);
    const [a, b, c] = [slots.queue("a"), slots.queue("b"), slots.queue("c")];
    const first = must(a);
    must(b);
    assert.equal(c.reserve(), null);
    first();
    must(c);
    assert.equal(a.reserve(), null);
  });

  it("1 つのプロジェクトが、複数の枠を使える", () => {
    const a = new Slots(3).queue("a");
    must(a);
    must(a);
    must(a);
    assert.equal(a.reserve(), null);
  });

  it("同じ予約を 2 回返しても、空きは 1 つしか増えない", () => {
    const slots = new Slots(2);
    const a = slots.queue("a");
    const first = must(a);
    must(a);
    first();
    first();
    must(slots.queue("b"));
    assert.equal(slots.queue("c").reserve(), null);
  });

  it("空いた枠は、待ち始めた順に渡す。取り続けようとしても、待ちの後ろに回る", () => {
    const slots = new Slots(1);
    const [a, b, c] = [slots.queue("a"), slots.queue("b"), slots.queue("c")];
    let release = must(a);
    assert.equal(b.reserve(), null);
    assert.equal(c.reserve(), null);
    release();
    assert.equal(a.reserve(), null, "返した本人は、待っている b と c の後ろ");
    assert.equal(c.reserve(), null, "c は b の後ろ");
    release = must(b);
    release();
    assert.equal(a.reserve(), null, "先に待っている c がいる");
    release = must(c);
    release();
    must(a);
  });

  it("待っている間に何度予約しようとしても、順番は変わらず、待ちは増えない", () => {
    const slots = new Slots(1);
    const [a, b, c] = [slots.queue("a"), slots.queue("b"), slots.queue("c")];
    let release = must(a);
    for (let i = 0; i < 3; i++) assert.equal(b.reserve(), null);
    assert.equal(c.reserve(), null);
    assert.equal(b.reserve(), null);
    release();
    release = must(b);
    release();
    must(c)();
    must(a);
  });

  it("取り下げた待ちは残らない。予約済みの枠は、取り下げても返らない", () => {
    const slots = new Slots(1);
    const [a, b, c] = [slots.queue("a"), slots.queue("b"), slots.queue("c")];
    const release = must(a);
    a.withdraw(); // 待っていなければ、何も起きない
    assert.equal(b.reserve(), null, "a の枠は使われたまま");
    assert.equal(c.reserve(), null);
    b.withdraw();
    b.withdraw();
    release();
    must(c);
  });

  it("待っているプロジェクトの分より多く空いていれば、ほかも予約できる", () => {
    const slots = new Slots(2);
    const [a, b, c] = [slots.queue("a"), slots.queue("b"), slots.queue("c")];
    const [x, y] = [must(a), must(a)];
    assert.equal(b.reserve(), null);
    x();
    y();
    must(c); // 1 つは b の分として残る
    assert.equal(a.reserve(), null);
    must(b);
  });

  it("予約と起動の間に await があっても、並行した予約は上限を超えない", async () => {
    const slots = new Slots(2);
    let now = 0;
    let peak = 0;
    let done = 0;
    await Promise.all(
      Array.from({ length: 6 }, async (_, i) => {
        const q = slots.queue(`p${i}`);
        let release: (() => void) | null;
        while (!(release = q.reserve())) await sleep(1);
        peak = Math.max(peak, ++now);
        await sleep(5);
        now--;
        done++;
        release();
      }),
    );
    assert.equal(done, 6);
    assert.equal(peak, 2);
  });
});

/** 枠を共有する、2 つのプロジェクト */
function pair(t: TestContext, max: number, over: { a?: Record<string, unknown>; b?: Record<string, unknown> } = {}, now?: () => Date) {
  const slots = new Slots(max);
  const make = (name: string, config: Record<string, unknown> = {}) => {
    const s = setup(config, { now });
    const deps: Deps = { config: s.config, tracker: s.tracker, proposer: s.proposer, git: s.git, runner: s.runner, now, slots: slots.queue(name) };
    const orch = new Orchestrator(deps);
    t.after(() => orch.shutdown());
    return { s, orch };
  };
  return { a: make("a", over.a), b: make("b", over.b) };
}

const add = (s: Setup, n: number, title = "[gate]", text = body) => s.tracker.add({ number: n, title, body: text, labels: ["ai:ready"] });
const launched = (s: Setup, n: number) => existsSync(join(dirOf(s, n), "out", "request.json"));
/** [gate] の run を終わらせ、結果を扱えるところまで待つ。tick は呼ばない */
async function open(s: Setup, n: number) {
  const status = join(dirOf(s, n), "out", "status.json");
  const until = async (cond: () => boolean) => {
    const deadline = Date.now() + 30_000;
    while (!cond()) {
      assert.ok(Date.now() < deadline, `issue-${n} が終わらない`);
      await sleep(30);
    }
  };
  await until(() => existsSync(status));
  writeFileSync(join(dirOf(s, n), "out", "release"), "");
  await until(() => (JSON.parse(readFileSync(status, "utf8")) as { state: string }).state !== "running");
  // status.json を書いてからプロセスが終わるまでの時間は決まっていない。sandbox.pid は、終了がオーケストレーターに届くと消える
  await until(() => !existsSync(join(dirOf(s, n), "out", "sandbox.pid")));
}

describe("枠を共有するオーケストレーター", { concurrency: 4 }, () => {
  it("並行して tick しても、合計は上限を超えない", T, async (t) => {
    const { a, b } = pair(t, 1);
    add(a.s, 1);
    add(a.s, 2);
    add(b.s, 1);
    await Promise.all([a.orch.tick(), b.orch.tick()]);
    await Promise.all([a.orch.tick(), b.orch.tick()]);
    assert.equal(a.orch.runningCount + b.orch.runningCount, 1);
  });

  it("上限の中でも、各設定の concurrency が効く。自分の上限で待つプロジェクトは、ほかの枠をふさがない", T, async (t) => {
    const { a, b } = pair(t, 2, { a: { concurrency: 1 } });
    add(a.s, 1);
    add(a.s, 2);
    await a.orch.tick();
    await a.orch.tick();
    assert.equal(a.orch.runningCount, 1);
    add(b.s, 1);
    await b.orch.tick();
    assert.equal(b.orch.runningCount, 1);
  });

  it("run が終わって空いた枠は、待っていたプロジェクトに渡る", T, async (t) => {
    const { a, b } = pair(t, 1);
    add(a.s, 1);
    await a.orch.tick();
    add(b.s, 1);
    await b.orch.tick(); // b が先に待つ
    assert.equal(b.orch.runningCount, 0);
    add(a.s, 2);
    await a.orch.tick();

    await open(a.s, 1);
    await a.orch.tick(); // 結果を扱って枠を返す。続けて issue-2 を起動してはいけない
    assert.deepEqual(a.s.tracker.labelsOf("1"), ["ai:review"]);
    assert.equal(a.orch.runningCount, 0);
    assert.equal(launched(a.s, 2), false);
    await b.orch.tick();
    assert.equal(b.orch.runningCount, 1);

    await open(b.s, 1);
    await b.orch.tick();
    await a.orch.tick();
    assert.equal(launched(a.s, 2), true);
  });

  const cannot: [string, (s: Setup) => void][] = [
    ["本文が空で着手できない", (s) => void add(s, 1, "[gate]", "")],
    ["依存の issue が開いている", (s) => {
      s.tracker.add({ number: 9, title: "先の作業", body });
      add(s, 1, "[gate]", `${body}blocked by #9\n`);
    }],
    ["ワークスペースの準備に失敗する", (s) => {
      s.config.repo.cloneUrl = join(s.root, "no-such.git");
      add(s, 1);
    }],
  ];
  for (const [name, prepare] of cannot) {
    it(`起動しなければ、予約した枠を返す（${name}）`, T, async (t) => {
      const { a, b } = pair(t, 1, { a: { retryBackoffMs: 600_000 } });
      prepare(a.s);
      add(b.s, 1);
      await a.orch.tick();
      assert.equal(a.orch.runningCount, 0);
      await b.orch.tick();
      assert.equal(b.orch.runningCount, 1);
    });
  }

  it("起動に失敗しても、枠を返す", T, async (t) => {
    const { a, b } = pair(t, 1, { a: { retryBackoffMs: 600_000 } });
    a.s.runner.start = () => {
      throw new Error("起動できない");
    };
    add(a.s, 1);
    add(b.s, 1);
    await a.orch.tick();
    assert.equal(stateOf(a.s, 1).status, "retry_wait");
    await b.orch.tick();
    assert.equal(b.orch.runningCount, 1);
  });

  const gone: [string, (s: Setup) => void][] = [
    ["ready を外された", (s) => s.tracker.humanUnlabels("1", "ai:ready")],
    ["issue の一覧を取得できなくなった", (s) => s.tracker.failNext("listByLabel", 1_000)],
  ];
  for (const [name, change] of gone) {
    it(`待っていたプロジェクトが${name}ら、待ちは残らず、ほかが続けて起動する`, T, async (t) => {
      const { a, b } = pair(t, 1);
      add(b.s, 1);
      await b.orch.tick();
      add(a.s, 1);
      await a.orch.tick(); // 待ちに入る
      assert.equal(a.orch.runningCount, 0);
      add(b.s, 2);
      await b.orch.tick(); // a の後ろに並ぶ
      change(a.s);
      await open(b.s, 1);
      await a.orch.tick().catch(() => {});
      await b.orch.tick();
      assert.equal(launched(b.s, 2), true);
    });
  }

  it("自動の再試行も枠を使う。空くまで起動せず、空いた枠は新しい issue より先に渡る", T, async (t) => {
    const c = clock();
    const { a, b } = pair(t, 1, { a: { retryBackoffMs: 1_000 } }, c.now);
    add(a.s, 1, "[flaky]");
    await a.orch.tick();
    const deadline = Date.now() + 30_000;
    while (stateOf(a.s, 1).status !== "retry_wait") {
      assert.ok(Date.now() < deadline, "retry_wait にならない");
      await sleep(40);
      await a.orch.tick();
    }
    add(b.s, 1);
    await b.orch.tick();
    assert.equal(b.orch.runningCount, 1, "再試行を待つ間は、枠を持たない");

    c.ms += 5_000;
    await a.orch.tick();
    assert.equal(a.orch.runningCount, 0);
    assert.equal(attemptsOf(a.s, 1), 1);

    add(b.s, 2);
    await b.orch.tick(); // 再試行の後ろに並ぶ
    await open(b.s, 1);
    await b.orch.tick();
    assert.equal(launched(b.s, 2), false, "待っている再試行が先");
    await a.orch.tick();
    assert.equal(a.orch.runningCount, 1);
  });

  /** a の issue-1 が質問で止まり、その枠を返したところまで進める */
  async function stopped(a: ReturnType<typeof pair>["a"]) {
    add(a.s, 1, "[blocked_gate]");
    await a.orch.tick();
    const deadline = Date.now() + 30_000;
    while (closings(a.s, 1).length === 0) {
      assert.ok(Date.now() < deadline, "issue-1 が停止しない");
      await sleep(40);
      await a.orch.tick();
    }
    assert.equal(a.orch.runningCount, 0);
  }

  it("回答による再開も枠を使う。空くまで回答を未処理のまま残し、空いた枠は待っていた再開に渡る", T, async (t) => {
    const { a, b } = pair(t, 1);
    await stopped(a);
    add(b.s, 1);
    await b.orch.tick();
    assert.equal(b.orch.runningCount, 1, "回答を待つ間は、枠を持たない");

    const replyId = reply(a.s, 1);
    await a.orch.tick();
    assert.equal(a.orch.runningCount, 0);
    assert.equal(receiptOf(a.s, 1, replyId), null, "適用も却下もしない");
    assert.deepEqual(closings(a.s, 1), [null]);
    assert.equal(attemptsOf(a.s, 1), 1);

    add(b.s, 2);
    await b.orch.tick(); // 再開の後ろに並ぶ
    await open(b.s, 1);
    await b.orch.tick();
    assert.equal(launched(b.s, 2), false, "待っている再開が先");

    await a.orch.tick();
    assert.equal(a.orch.runningCount, 1);
    assert.equal(receiptOf(a.s, 1, replyId)?.result, "accepted");
    assert.deepEqual(closings(a.s, 1), ["resumed"]);
    await b.orch.tick();
    assert.equal(launched(b.s, 2), false, "再開した run が枠を使っている");
  });

  const notResumed: [string, (s: Setup) => () => void][] = [
    ["ブランチの取り込みに失敗する", (s) => {
      let calls = 0;
      s.git.syncBranch = async () => {
        calls++;
        throw new Error("syncBranch failed");
      };
      return () => assert.equal(calls, 1, "再開を試みている");
    }],
    ["issue を確認できない", (s) => {
      s.tracker.failNext("getIssue", 1);
      return () => assert.deepEqual(closings(s, 1), [null], "未解決のまま");
    }],
    ["issue が閉じられていた", (s) => {
      s.tracker.close("1");
      return () => assert.deepEqual(closings(s, 1), ["issue_closed"]);
    }],
  ];
  for (const [name, prepare] of notResumed) {
    it(`回答があっても再開しなければ、予約した枠を返す（${name}）`, T, async (t) => {
      const { a, b } = pair(t, 1, { a: { retryBackoffMs: 600_000 } });
      await stopped(a);
      reply(a.s, 1);
      const check = prepare(a.s);
      await a.orch.tick();
      check();
      assert.equal(a.orch.runningCount, 0);
      add(b.s, 1);
      await b.orch.tick();
      assert.equal(b.orch.runningCount, 1);
    });
  }
});
