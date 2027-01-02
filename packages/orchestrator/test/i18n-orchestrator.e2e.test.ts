import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { writeReply, type Reply } from "@snpa/common";
import { assertEnglish, snpa } from "./i18n-helpers.js";

/* 英語のときの、issue のコメント、停止の理由、「確定事項」の見出し、却下の理由、ログ（docs/specs/issue-174.md） */

// 言語は読み込みの時点で決まるので、設定してから読み込む
process.env.SNPA_LANG = "en";
const { T, body, dirOf, lastStop, receiptOf, reply, settle, setup, stateOf } = await import("./helpers.js");
const { addIssue, fakeHook, logged, processed, until } = await import("./hook-helpers.js");
const { addendumHeads } = await import("../src/orchestrator/proposal.js");
const { createLogView } = await import("../src/log-view.js");
const { checkReply, judgeReplies } = await import("../src/orchestrator/replies.js");

type Setup = ReturnType<typeof setup>;
/** 偽 sandbox と偽 proposer が書いた文（AI の書いた文と、sandbox の status.error.message） */
const FAKE = ["ページサイズの上限と既定値が指示書に無い。", "指示書に数値の記載なし", "境界値テストが書けない", "最大100/既定20", "既存APIと揃える", "設定が不正", "指摘が解消しない", "指摘事項なし", "一時的な失敗", "最大50、既定10", "最大100、既定20（AI案）", "既存の一覧APIと揃えるのが自然"];
const comments = (s: Setup, n: number) => (s.tracker.comments.get(String(n)) ?? []).map((c) => c.body);
const assertComments = (s: Setup, n: number) => {
  assert.ok(comments(s, n).length > 0, `issue ${n} にコメントがありません`);
  assertEnglish(comments(s, n).join("\n"), ...FAKE);
};
const remoteSpec = (s: Setup, n: number) => s.remoteFile(stateOf(s, n).branch, "docs/spec/x.md");

describe("英語のときの停止と完了", () => {
  it("停止の理由と、issue のコメントと、ログが英語になる", { timeout: 180_000 }, async () => {
    const s = setup();
    const titles = ["[loop]", "[fatal]", "[cancelled]", "[blocked_empty]", "[blocked]"];
    titles.forEach((title, i) => s.tracker.add({ number: i + 1, title, body, labels: ["ai:ready"] }));
    const { make, logs } = logged(s);
    await settle(make(), 150_000);
    for (const [i, title] of titles.entries()) {
      const stop = lastStop(s, i + 1);
      assert.ok(stop.message, title);
      assertEnglish(stop.message, ...FAKE);
      assertComments(s, i + 1);
    }
    assertEnglish(JSON.stringify(logs), ...FAKE);
  });

  it("着手できないときの停止の理由とコメントが英語になる", T, async () => {
    const s = setup();
    const bodies = ["spec: a b\n", "", "spec: ../outside.md\n"];
    bodies.forEach((b, i) => s.tracker.add({ number: i + 1, title: "[ok]", body: b, labels: ["ai:ready"] }));
    const noStack = setup({ defaultStack: undefined });
    noStack.tracker.add({ number: 1, title: "[ok]", body, labels: ["ai:ready"] });
    await settle(s.orch);
    await settle(noStack.orch);
    for (const [target, n] of [[s, 1], [s, 2], [s, 3], [noStack, 1]] as const) {
      assertEnglish(lastStop(target, n).message);
      assertComments(target, n);
    }
  });

  it("完了のコメントは英語になる（PR の URL の有無）", T, async () => {
    const s = setup();
    s.tracker.add({ number: 1, title: "[ok]", body, labels: ["ai:ready"] });
    s.tracker.add({ number: 2, title: "[no_pr]", body, labels: ["ai:ready"] });
    await settle(s.orch);
    await s.orch.tick();
    assertComments(s, 1);
    assertComments(s, 2);
  });

  it("「確定事項」の見出しは英語で追記し、そのまま再開できる", T, async () => {
    const s = setup();
    s.tracker.add({ number: 1, title: "[blocked]", body, labels: ["ai:ready"] });
    await settle(s.orch);
    reply(s, 1);
    await settle(s.orch);
    const spec = remoteSpec(s, 1);
    assert.ok(spec.includes(`${addendumHeads(1).en}kaz29)`), spec);
    assert.ok(!spec.includes("確定事項"), spec);
    assert.ok(s.tracker.labelsOf("1").includes("ai:review"));
  });

  it("日本語で記録した停止と却下の理由は、そのまま表示し、回答して再開できる", T, async () => {
    const s = setup();
    s.tracker.add({ number: 1, title: "[blocked]", body, labels: ["ai:ready"] });
    await settle(s.orch);
    // 日本語の環境で書いた停止にする
    const path = join(dirOf(s, 1), "stops", `${lastStop(s, 1).stopId}.json`);
    const recorded = "不明点があり、進められません。";
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), message: recorded }));

    const view = await snpa(["reply", s.config.runsRoot]);
    assert.equal(view.code, 0, view.all);
    assert.ok(view.out.includes(recorded), view.out);
    assertEnglish(view.out, recorded, ...FAKE);

    const wrote = await snpa(["reply", s.config.runsRoot, "issue-1", "resume", "--answer", "b1=最大50、既定10"]);
    assert.equal(wrote.code, 0, wrote.all);
    await settle(s.orch);
    assert.equal(lastStop(s, 1).message, recorded);
    assert.ok(s.tracker.labelsOf("1").includes("ai:review"));
    assert.ok(remoteSpec(s, 1).includes(addendumHeads(1).en));
  });

  it("却下の理由が英語になる", T, async () => {
    const s = setup();
    s.tracker.add({ number: 1, title: "[blocked]", body, labels: ["ai:ready"] });
    await settle(s.orch);
    const ids = [
      reply(s, 1, { answers: [] }),
      reply(s, 1, { stopId: "999" }),
    ];
    await settle(s.orch);
    for (const id of ids) {
      const receipt = receiptOf(s, 1, id)!;
      assert.equal(receipt.result, "rejected");
      assertEnglish(receipt.reason!);
    }
  });

  it("checkReply と judgeReplies の却下の理由は、どれも英語になる", () => {
    const stop = {
      schemaVersion: 1, uid: "u", stopId: "001", runId: "issue-1", createdAt: "2026-01-01T00:00:00Z", kind: "blocked", message: "m", allowedActions: ["resume", "abort"],
      blockers: [{ id: "b1", kind: "other", question: "q", evidence: "", impact: "", options: [] }, { id: "b2", kind: "other", question: "q", evidence: "", impact: "", options: [] }],
    } as any;
    const value = (over: Partial<Reply> = {}) =>
      ({ runId: "issue-1", stopId: "001", action: "resume", answers: [{ blockerId: "b1", answer: "a" }, { blockerId: "b2", answer: "a" }], repliedBy: "k", ...over }) as Reply;
    for (const reason of [
      checkReply(stop, value({ runId: "issue-2" })),
      checkReply({ ...stop, allowedActions: ["abort"] }, value()),
      checkReply({ ...stop, allowedActions: ["resume"] }, value({ action: "abort", answers: [] })),
      checkReply(stop, value({ answers: [{ blockerId: "b1", answer: " " }, { blockerId: "b9", answer: "a" }, { blockerId: "b9", answer: "a" }] })),
    ]) assertEnglish(reason!);

    const entry = (stopId: string, closed?: string) => ({ stopId, stop: { ok: true, value: { ...stop, stopId } }, closed: closed && { ok: true, value: { reason: closed } } }) as any;
    const replyEntry = (replyId: string, over: Partial<Reply> = {}) => ({ replyId, stopId: over.stopId ?? "001", reply: { ok: true, value: value(over) } }) as any;
    const reasons: string[] = [];
    const judge = (stops: any[], replies: any[], reflected?: string) =>
      judgeReplies({ runId: "issue-1", stops, replies, receipts: [], reflected });
    const collect = (j: ReturnType<typeof judge>) => reasons.push(...[...j.reject, ...(j.displaced ? [j.displaced] : [])].map((r) => r.reason));
    for (const closed of ["resumed", "aborted", "restarted", "superseded", "issue_closed"]) collect(judge([entry("001", closed)], [replyEntry("001")]));
    collect(judge([entry("001"), entry("002")], [replyEntry("001", { stopId: "001" })]));
    collect(judge([entry("001")], [replyEntry("001", { stopId: "999" })]));
    collect(judge([entry("001", "resumed")], [replyEntry("001", { stopId: "999" })]));
    collect(judge([entry("001")], [replyEntry("001", { runId: "issue-2" }), replyEntry("002")]));
    collect(judge([entry("001")], [replyEntry("001"), replyEntry("002")], "001"));
    collect(judge([entry("001")], [replyEntry("001"), replyEntry("002", { answers: [] })], "001"));
    assert.ok(reasons.length >= 10);
    assertEnglish(reasons.join("\n"));
  });

  it("日本語で書いていたログ（review hook）も、端末の表示が項目の羅列にならず英語になる", T, async () => {
    const hook = fakeHook();
    const s = setup({ hooks: hook.hooks(), retryBackoffMs: 10, maxRetries: 1 });
    try {
      hook.mode("fail");
      addIssue(s, 1);
      const { make, logs } = logged(s);
      const orch = make();
      await until(orch, () => hook.calls().length >= 2, "やり直し");
      await processed(orch, hook);
      const view = createLogView({ color: false });
      const shown = logs.filter((l) => l.meta?.deliveryId !== undefined).map((l) => view({ ...l, runsRoot: s.config.runsRoot }, new Date()) ?? "");
      assert.ok(shown.length >= 3, JSON.stringify(logs));
      assertEnglish(shown.join("\n"));
      assert.doesNotMatch(shown.join("\n"), /\b(deliveryId|runId)=/);
    } finally {
      hook.cleanup();
    }
  });
});
