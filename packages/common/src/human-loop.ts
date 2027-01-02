import { z } from "zod";
import { t } from "./lang.js";
import { Blocker, IsoDateTime, RunError, RunId, SCHEMA_VERSION, Status } from "./schema.js";

/* 人とのやり取り（runs/<runId>/ の stops / replies / receipts）。仕様: docs/human-loop.md */

/** stops / replies の連番。3 桁以上で、ファイル名と一致する（"001", "1000"）。 */
export const SeqId = z.string().regex(/^(00[1-9]|0[1-9]\d|[1-9]\d{2,})$/, t("連番（001 からの 3 桁以上）", "Sequence number (3 or more digits, starting at 001)"));

export const StopKind = z.enum(["blocked", "loop_exceeded", "failed", "needs_human"]);
export type StopKind = z.infer<typeof StopKind>;

export const ReplyAction = z.enum(["resume", "abort"]);
export type ReplyAction = z.infer<typeof ReplyAction>;

/** stops/<stopId>.json — 停止の内容 */
export const Stop = z
  .object({
    schemaVersion: z.literal(SCHEMA_VERSION),
    runId: RunId,
    stopId: SeqId,
    /** runs/ を掃除して連番が 001 に戻っても、過去の停止と区別するための ID */
    uid: z.uuid(),
    createdAt: IsoDateTime,
    kind: StopKind,
    /** 停止理由 */
    message: z.string().min(1),
    /** この停止への回答に使える action */
    allowedActions: z.array(ReplyAction).min(1),
    /** 質問。kind=blocked では 1 件以上 */
    blockers: z.array(Blocker).default([]),
    /** sandbox の status.json にあれば写す */
    lastReview: Status.shape.lastReview.default(null),
    error: RunError.nullable().default(null),
  })
  .refine((s) => s.kind !== "blocked" || s.blockers.length > 0, { path: ["blockers"], message: t("kind=blocked では 1 件以上必要", "At least one is required when kind=blocked") });
export type Stop = z.infer<typeof Stop>;

/** stops/<stopId>.draft.json — AI の回答案。推測を含む提案であり、確定ではない */
export const StopDraft = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  stopId: SeqId,
  createdAt: IsoDateTime,
  /** 根拠がなければ answer は空でよい（人が埋める） */
  proposals: z.array(z.object({ blockerId: Blocker.shape.id, answer: z.string(), rationale: z.string().default("") })),
});
export type StopDraft = z.infer<typeof StopDraft>;

/** stops/<stopId>.closed.json — 停止が解決した記録 */
export const StopClosed = z
  .object({
    schemaVersion: z.literal(SCHEMA_VERSION),
    stopId: SeqId,
    closedAt: IsoDateTime,
    reason: z.enum(["resumed", "aborted", "restarted", "superseded", "issue_closed"]),
    /** resumed / aborted のとき、適用した回答の連番 */
    replyId: SeqId.optional(),
  })
  .refine((c) => (c.reason !== "resumed" && c.reason !== "aborted") || c.replyId !== undefined, {
    path: ["replyId"],
    message: t("reason=resumed / aborted では必須", "Required when reason=resumed / aborted"),
  });
export type StopClosed = z.infer<typeof StopClosed>;

/**
 * replies/<replyId>.json — 人の回答。replyId はファイル名の連番で、中身には持たない。
 * 回答の不足・空・未知の blockerId は停止の内容と突き合わせないと分からないため、ここでは見ない。
 */
export const Reply = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  runId: RunId,
  createdAt: IsoDateTime,
  /** どの停止への回答か */
  stopId: SeqId,
  action: ReplyAction,
  answers: z.array(z.object({ blockerId: z.string(), answer: z.string() })).default([]),
  /** 進め方の指示。仕様の変更は仕様ドキュメントに書く */
  instructions: z.string().min(1).optional(),
  /** 回答者（自己申告）。コミットの trailer に入れるため改行や空白は不可 */
  repliedBy: z.string().regex(/^[A-Za-z0-9._@-]{1,64}$/, t("repliedBy は [A-Za-z0-9._@-] の 1〜64 文字", "repliedBy must be 1 to 64 characters of [A-Za-z0-9._@-]")),
});
export type Reply = z.infer<typeof Reply>;

/** receipts/<replyId>.json — 回答の処理結果 */
export const Receipt = z
  .object({
    schemaVersion: z.literal(SCHEMA_VERSION),
    replyId: SeqId,
    processedAt: IsoDateTime,
    /** 回答から読み取れたとき */
    stopId: SeqId.optional(),
    result: z.enum(["accepted", "rejected"]),
    /** rejected の理由。人が直せるように書く */
    reason: z.string().min(1).optional(),
  })
  .refine((r) => r.result !== "rejected" || r.reason !== undefined, { path: ["reason"], message: t("result=rejected では必須", "Required when result=rejected") });
export type Receipt = z.infer<typeof Receipt>;
