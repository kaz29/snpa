import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Reply, Stop, StopClosed, type ReceiptEntry, type ReplyEntry, type StopEntry } from "@agent-sandbox/common";
import { judgeReplies } from "../src/orchestrator/replies.js";

const at = "2026-12-26T10:00:00Z";
const blocker = (id: string) => ({ id, kind: "other", question: `${id}?` });
const stop = (stopId: string, over: Record<string, unknown> = {}, closed: string | null = null): StopEntry => ({
  stopId,
  stop: {
    ok: true,
    value: Stop.parse({
      schemaVersion: 1, runId: "issue-1", stopId, uid: "3f2b8c1e-5a4d-4e6f-9b7a-1c2d3e4f5a6b", createdAt: at,
      kind: "blocked", message: "m", allowedActions: ["resume", "abort"], blockers: [blocker("b1"), blocker("b2")], ...over,
    }),
  },
  draft: null,
  closed: closed ? { ok: true, value: StopClosed.parse({ schemaVersion: 1, stopId, closedAt: at, reason: closed, replyId: "001" }) } : null,
});
const full = [{ blockerId: "b1", answer: "x" }, { blockerId: "b2", answer: "y" }];
const reply = (replyId: string, over: Record<string, unknown> = {}): ReplyEntry => {
  const value = Reply.parse({ schemaVersion: 1, runId: "issue-1", createdAt: at, stopId: "001", action: "resume", answers: full, repliedBy: "kaz29", ...over });
  return { replyId, reply: { ok: true, value }, stopId: value.stopId };
};
const broken = (replyId: string, stopId: string | null): ReplyEntry => ({ replyId, reply: { ok: false, error: "壊れている" }, stopId });
const receipt = (replyId: string): ReceiptEntry => ({ replyId, receipt: { ok: false, error: "中身は見ない" } });
const judge = (stops: StopEntry[], replies: ReplyEntry[], receipts: ReceiptEntry[] = [], reflected: string | null = null) => {
  const r = judgeReplies({ runId: "issue-1", stops, replies, receipts, reflected });
  return { apply: r.apply?.replyId ?? null, reject: Object.fromEntries(r.reject.map((x) => [x.replyId, x.reason])) };
};

describe("回答の検証（judgeReplies）", () => {
  it("有効な回答を適用し、処理済みのものは見ない", () => {
    assert.deepEqual(judge([stop("001")], [reply("001")]), { apply: "001", reject: {} });
    assert.deepEqual(judge([stop("001")], [reply("001")], [receipt("001")]), { apply: null, reject: {} });
    assert.equal(judge([stop("001")], [reply("001", { action: "abort", answers: [] })]).apply, "001", "abort に回答は不要");
    assert.equal(judge([stop("001", { kind: "failed", blockers: [] })], [reply("001", { answers: [] })]).apply, "001");
  });

  it("回答の不足・空・未知・重複を却下する", () => {
    const reason = (answers: unknown[]) => {
      const r = judge([stop("001")], [reply("001", { answers })]);
      assert.equal(r.apply, null);
      return r.reject["001"]!;
    };
    assert.match(reason([full[0]]), /回答がありません: b2/);
    assert.match(reason([full[0], { blockerId: "b2", answer: " \n" }]), /回答が空です: b2/);
    assert.match(reason([...full, { blockerId: "b9", answer: "z" }]), /停止に無い blockerId です: b9/);
    assert.match(reason([...full, full[0]]), /重複しています: b1/);
  });

  it("許可されない action・runId の違い・無い停止・形式の不正を却下する", () => {
    const s = [stop("001", { kind: "needs_human", blockers: [], allowedActions: ["abort"] })];
    assert.match(judge(s, [reply("001")]).reject["001"]!, /resume を使えません.*ai:ready/);
    assert.match(judge([stop("001")], [reply("001", { runId: "issue-2" })]).reject["001"]!, /runId が違います/);
    assert.match(judge([stop("001")], [reply("001", { stopId: "009" })]).reject["001"]!, /停止 009 はありません。未解決の停止は 001/);
    assert.match(judge([], [reply("001")]).reject["001"]!, /停止 001 はありません/);
    assert.match(judge([stop("001")], [broken("001", null)]).reject["001"]!, /形式が不正/);
  });

  it("解決済みの停止と、最後ではない停止への回答を却下する", () => {
    assert.match(judge([stop("001", {}, "superseded"), stop("002")], [reply("001")]).reject["001"]!, /解決済み.*superseded/);
    assert.match(judge([stop("001"), stop("002")], [reply("001")]).reject["001"]!, /最後の停止ではありません.*002/);
    const corrupt: StopEntry = { ...stop("001"), closed: { ok: false, error: "x" } };
    assert.match(judge([corrupt], [reply("001")]).reject["001"]!, /解決済み/, "closed.json が壊れていても解決済み");
  });

  it("同じ停止への回答は最新だけを対象にし、不正でも古いものには戻らない", () => {
    const r = judge([stop("001")], [reply("001"), reply("002")]);
    assert.equal(r.apply, "002");
    assert.match(r.reject["001"]!, /置き換え済み.*002/);

    for (const newer of [broken("002", "001"), broken("002", null), reply("002", { stopId: "009" })]) {
      const x = judge([stop("001")], [reply("001"), newer]);
      assert.equal(x.apply, null);
      assert.match(x.reject["001"]!, /置き換え済み/);
      assert.doesNotMatch(x.reject["002"]!, /置き換え済み/);
    }
    assert.equal(judge([stop("001")], [reply("001"), broken("002", null)], [receipt("002")]).apply, null, "処理済みの回答も順序に含める");
  });

  it("古い回答が反映済みか確かめるまでは、最後の停止への回答を決めない。最新が abort なら確かめない", () => {
    const base = { runId: "issue-1", stops: [stop("001")], receipts: [] };
    for (const newer of [reply("002"), broken("002", "001")]) {
      const r = judgeReplies({ ...base, replies: [reply("001"), newer] });
      assert.deepEqual([r.apply, r.reject, r.unchecked.map((u) => u.replyId)], [null, [], ["001"]]);
    }
    const r = judgeReplies({ ...base, replies: [reply("001"), reply("002", { action: "abort", answers: [] })] });
    assert.deepEqual([r.apply?.replyId, r.reject.map((x) => x.replyId), r.unchecked], ["002", ["001"], []]);
    const failed = { ...base, stops: [stop("001", { kind: "failed", blockers: [] })] };
    assert.equal(judgeReplies({ ...failed, replies: [reply("001", { answers: [] }), reply("002", { answers: [] })] }).apply?.replyId, "002", "blocked 以外は確かめない");
  });

  it("古い回答が反映済みなら、最新が resume なら古いほうを適用し、abort なら abort、不正なら古いほうを残す", () => {
    const stops = [stop("001")];
    const resume = judgeReplies({ runId: "issue-1", stops, replies: [reply("001"), reply("002")], receipts: [], reflected: "001" });
    assert.deepEqual([resume.apply?.replyId, resume.reject, resume.displaced?.replyId], ["001", [], "002"]);

    const abort = judge(stops, [reply("001"), reply("002", { action: "abort", answers: [] })], [], "001");
    assert.equal(abort.apply, "002");
    assert.match(abort.reject["001"]!, /置き換え済み/);

    const bad = judge(stops, [reply("001"), broken("002", null)], [], "001");
    assert.equal(bad.apply, null);
    assert.deepEqual(Object.keys(bad.reject), ["002"]);
    assert.match(bad.reject["002"]!, /回答 001 は仕様に反映済み.*abort/);
    assert.deepEqual(judge(stops, [reply("001"), broken("002", null)], [receipt("002")], "001"), { apply: null, reject: {} }, "次の回答を待つ");
    const next = judgeReplies({ runId: "issue-1", stops, replies: [reply("001"), broken("002", null), reply("003")], receipts: [receipt("002")], reflected: "001" });
    assert.deepEqual([next.apply?.replyId, next.displaced?.replyId], ["001", "003"]);
  });

  it("連番は数値の順で比べる", () => {
    assert.equal(judge([stop("001")], [reply("999"), reply("1000")]).apply, "1000");
  });
});
