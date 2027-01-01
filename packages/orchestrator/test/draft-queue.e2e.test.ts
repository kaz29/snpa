import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { readStops, writeStop } from "@snpa/common";
import type { Orchestrator } from "../src/orchestrator/orchestrator.js";
import type { BlockerProposal, Proposer } from "../src/orchestrator/ports.js";
import { T, body, clock, closings, dirOf, eventsOf, lastStop, receiptOf, reply, settle, setup, sleep, type Setup } from "./helpers.js";

/* 回答案を tick の外で、1 件ずつ作る（docs/specs/issue-242.md） */

const TIMEOUT_MS = 1_234_000;
type Input = Parameters<Proposer["propose"]>[0];
interface Call {
  n: number;
  release(): void;
  fail(message: string): void;
}

/** テストが release か fail を呼ぶまで終わらない proposer。呼ばれた順に返す */
function gated(s: Setup): Call[] {
  const calls: Call[] = [];
  s.proposer.propose = (input: Input) =>
    new Promise<BlockerProposal[]>((resolve, reject) => {
      calls.push({
        n: input.issue.number,
        release: () => resolve(input.blockers.map((b) => ({ blockerId: b.id, answer: `案 ${input.issue.number}`, rationale: "理由" }))),
        fail: (message) => reject(new Error(message)),
      });
    });
  return calls;
}

/** tick が回答案の作成を待っていれば、時間切れで失敗する */
async function within<T>(promise: Promise<T>, what = "tick が回答案の作成を待っています", ms = 20_000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(what)), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

/** 条件が満たされるまで tick を回す */
async function pump(orch: Orchestrator, cond: () => boolean, what: string) {
  const deadline = Date.now() + 40_000;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timeout: ${what}`);
    await within(orch.tick());
    await sleep(40);
  }
}
async function ticks(orch: Orchestrator, count = 5) {
  for (let i = 0; i < count; i++) {
    await within(orch.tick());
    await sleep(20);
  }
}

const add = (s: Setup, n: number, scenario = "blocked") => s.tracker.add({ number: n, title: `[${scenario}]`, body, labels: ["ai:ready"] });
const labeled = (s: Setup, n: number, label: string) => s.tracker.labelsOf(String(n)).includes(label);
const draftOf = (s: Setup, n: number) => readStops(dirOf(s, n)).at(-1)!.draft;
const answerOf = (s: Setup, n: number) => {
  const d = draftOf(s, n);
  return d?.ok ? d.value.proposals[0]!.answer : null;
};
const draftEvents = (s: Setup, n: number) => eventsOf(s, n).filter((e) => e.type.startsWith("draft_"));
const draftTypes = (s: Setup, n: number) => draftEvents(s, n).map((e) => e.type);

/** 2 件が blocked で止まり、1 件目の回答案を作っているところまで進める。戻り値は、作成中と順番待ちの issue の番号 */
async function twoStopped(s: Setup, orch: Orchestrator, calls: Call[]) {
  add(s, 1);
  add(s, 2);
  await pump(orch, () => labeled(s, 1, "ai:blocked") && labeled(s, 2, "ai:blocked") && calls.length >= 1, "2 件の停止と、回答案の作成の開始");
  await ticks(orch);
  const making = calls[0]!.n;
  return { making, waiting: 3 - making };
}

/** 停止の記録を、同じ連番で別の停止（別の uid）に置き換える。run を消して始め直した場合の再現 */
function replaceStop(s: Setup, n: number) {
  const { stopId: _, uid: __, schemaVersion: ___, ...rest } = lastStop(s, n);
  rmSync(join(dirOf(s, n), "stops", "001.json"));
  writeStop(dirOf(s, n), rest);
}

describe("回答案を作っている間も、ほかの run の処理を進める", { concurrency: 4 }, () => {
  it("回答案の作成が終わらなくても、着手、終了の処理、再試行が進む", T, async () => {
    const s = setup();
    const calls = gated(s);
    const orch = s.orch;
    add(s, 1);
    await pump(orch, () => calls.length === 1, "回答案の作成の開始");
    add(s, 2, "ok");
    add(s, 3, "flaky");
    await pump(orch, () => labeled(s, 2, "ai:review") && labeled(s, 3, "ai:review"), "ほかの run の完了");
    assert.equal(draftOf(s, 1), null);
    assert.ok(orch.pendingDrafts > 0, "作成中の回答案がある");

    calls[0]!.release();
    await within(settle(orch), "回答案の作成が終わらない");
    assert.equal(answerOf(s, 1), "案 1");
    assert.deepEqual(draftTypes(s, 1), ["draft_started", "draft_written"]);
    assert.equal(orch.pendingDrafts, 0);
  });

  it("回答案の作成が終わらなくても、人が止めた run を終える", T, async () => {
    const c = clock();
    const s = setup({}, { now: c.now });
    const calls = gated(s);
    add(s, 1);
    await pump(s.orch, () => calls.length === 1, "回答案の作成の開始");
    add(s, 2, "gate");
    await pump(s.orch, () => labeled(s, 2, "ai:running") && s.orch.runningCount === 1, "ほかの run の開始");
    s.tracker.humanUnlabels("2", "ai:running");
    await pump(
      s.orch,
      () => {
        c.ms += 5_000; // 止める操作は、間をあけて 2 回確かめる
        return labeled(s, 2, "ai:needs-human");
      },
      "人が止めた run の終了",
    );
    calls[0]!.release();
    await within(settle(s.orch), "回答案の作成が終わらない");
  });

  it("回答案より先に届いた回答は、待たずに適用し、解決した停止の回答案は書かない", T, async () => {
    const s = setup();
    const calls = gated(s);
    add(s, 1);
    await pump(s.orch, () => calls.length === 1, "回答案の作成の開始");
    const id = reply(s, 1);
    await pump(s.orch, () => labeled(s, 1, "ai:review"), "回答の適用と完了");
    assert.equal(receiptOf(s, 1, id)!.result, "accepted");
    assert.deepEqual(closings(s, 1), ["resumed"]);

    calls[0]!.release();
    await within(settle(s.orch), "回答案の作成が終わらない");
    assert.equal(draftOf(s, 1), null);
    assert.ok(!draftTypes(s, 1).includes("draft_written"), JSON.stringify(draftTypes(s, 1)));
  });

  it("回答案は 1 件ずつ作り、期限は作り始めた時から数える", T, async () => {
    const c = clock();
    const s = setup({ proposer: { command: ["true"], timeoutMs: TIMEOUT_MS } }, { now: c.now });
    const calls = gated(s);
    const { making, waiting } = await twoStopped(s, s.orch, calls);
    assert.equal(calls.length, 1, "前の作成が終わるまで、次は始めない");
    assert.deepEqual(draftTypes(s, waiting), [], "順番待ちの間は、作成中にしない");

    c.ms += 600_000;
    calls[0]!.release();
    await pump(s.orch, () => calls.length === 2, "次の回答案の作成の開始");
    assert.equal(calls[1]!.n, waiting);
    const started = draftEvents(s, waiting)[0]!;
    assert.equal(started.type, "draft_started");
    assert.equal((started as { expiresAt?: string }).expiresAt, new Date(c.ms + TIMEOUT_MS).toISOString());

    calls[1]!.release();
    await within(settle(s.orch), "回答案の作成が終わらない");
    assert.deepEqual([answerOf(s, making), answerOf(s, waiting)], [`案 ${making}`, `案 ${waiting}`]);
  });

  it("順番待ちの間に解決した停止の回答案は、作らない", T, async () => {
    const s = setup();
    const calls = gated(s);
    const { waiting } = await twoStopped(s, s.orch, calls);
    const id = reply(s, waiting, { action: "abort" });
    await pump(s.orch, () => receiptOf(s, waiting, id) !== null, "abort の適用");
    calls[0]!.release();
    await within(settle(s.orch), "回答案の作成が終わらない");
    assert.equal(calls.length, 1);
    assert.equal(draftOf(s, waiting), null);
    assert.deepEqual(draftTypes(s, waiting), []);
  });

  it("停止が同じ番号の別の停止（uid が違う）に替わっていたら、作らない、書かない", T, async () => {
    const s = setup();
    const calls = gated(s);
    const { making, waiting } = await twoStopped(s, s.orch, calls);
    replaceStop(s, making);
    replaceStop(s, waiting);
    calls[0]!.release();
    await within(settle(s.orch), "回答案の作成が終わらない");
    assert.equal(calls.length, 1, "替わった停止の分は作らない");
    assert.deepEqual([draftOf(s, making), draftOf(s, waiting)], [null, null]);
  });

  it("1 件の作成に失敗しても、順番待ちの回答案は作る", T, async () => {
    const s = setup();
    const calls = gated(s);
    const { making, waiting } = await twoStopped(s, s.orch, calls);
    calls[0]!.fail("proposer down");
    await pump(s.orch, () => calls.length === 2, "次の回答案の作成の開始");
    calls[1]!.release();
    await within(settle(s.orch), "回答案の作成が終わらない");
    assert.deepEqual(draftTypes(s, making), ["draft_started", "draft_failed"]);
    assert.deepEqual([draftOf(s, making), answerOf(s, waiting)], [null, `案 ${waiting}`]);
  });

  it("作成中や順番待ちの停止を、起動時の確認が見つけても、2 回は作らない", T, async () => {
    const s = setup();
    const calls = gated(s);
    await twoStopped(s, s.orch, calls);
    s.orch.recover();
    await ticks(s.orch);
    calls[0]!.release();
    await pump(s.orch, () => calls.length === 2, "次の回答案の作成の開始");
    calls[1]!.release();
    await within(settle(s.orch), "回答案の作成が終わらない");
    await ticks(s.orch);
    assert.deepEqual(calls.map((c) => c.n).sort(), [1, 2]);
  });

  it("再起動後の作り直しも、tick の外で 1 件ずつ行う", T, async () => {
    const s = setup();
    add(s, 1);
    add(s, 2);
    await settle(s.orch);
    for (const n of [1, 2]) rmSync(join(dirOf(s, n), "stops", "001.draft.json"));

    const calls = gated(s);
    const orch = s.make();
    orch.recover();
    add(s, 3, "ok");
    await pump(orch, () => labeled(s, 3, "ai:review") && calls.length >= 1, "ほかの issue の完了");
    assert.equal(calls.length, 1);
    calls[0]!.release();
    await pump(orch, () => calls.length === 2, "次の回答案の作成の開始");
    calls[1]!.release();
    await within(settle(orch), "回答案の作成が終わらない");
    assert.deepEqual([answerOf(s, 1), answerOf(s, 2)], ["案 1", "案 2"]);
  });

  it("別のプロジェクトの回答案の作成は、待たずに始める", T, async () => {
    const projects = [setup(), setup()];
    const calls = projects.map(gated);
    for (const [i, s] of projects.entries()) {
      add(s, 1);
      await pump(s.orch, () => calls[i]!.length === 1, "回答案の作成の開始");
    }
    for (const [i, s] of projects.entries()) {
      calls[i]![0]!.release();
      await within(settle(s.orch), "回答案の作成が終わらない");
      assert.equal(answerOf(s, 1), "案 1");
    }
  });

  it("shutdown は回答案の作成を待たず、順番待ちの分は始めない", T, async () => {
    const s = setup();
    const calls = gated(s);
    await twoStopped(s, s.orch, calls);
    await within(s.orch.shutdown(), "shutdown が回答案の作成を待っています");
    calls[0]!.release();
    await sleep(500);
    assert.equal(calls.length, 1);
  });
});
