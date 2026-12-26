import type { ReceiptEntry, Reply, ReplyEntry, Stop, StopClosed, StopEntry } from "@agent-sandbox/common";

/* 回答（replies/）の検証。副作用は持たない。仕様: docs/human-loop.md「回答の取り込み」 */

export interface AcceptableReply {
  replyId: string;
  reply: Reply;
  stop: Stop;
}
export interface RejectedReply {
  replyId: string;
  stopId?: string;
  /** 人が直せるように書く */
  reason: string;
}

const CLOSED_REASONS: Record<StopClosed["reason"], string> = {
  resumed: "回答で再開済み",
  aborted: "回答で中止済み",
  restarted: "`ai:ready` で仕切り直し済み",
  superseded: "新しい停止に置き換え済み",
  issue_closed: "issue が閉じられた",
};

/** 停止の内容と回答を突き合わせる。問題があれば理由を返し、適用できるなら null。 */
export function checkReply(stop: Stop, reply: Reply): string | null {
  if (reply.runId !== stop.runId) return `runId が違います（この run: ${stop.runId}、回答: ${reply.runId}）`;
  if (!stop.allowedActions.includes(reply.action)) {
    return `この停止には ${reply.action} を使えません（使えるもの: ${stop.allowedActions.join(", ")}）。${
      reply.action === "resume" ? "停止理由を直してから、issue に `ai:ready` を付け直してください" : ""
    }`;
  }
  if (stop.kind !== "blocked" || reply.action !== "resume") return null;

  const known = new Set(stop.blockers.map((b) => b.id));
  const seen = new Set<string>();
  const duplicated = new Set<string>();
  const answered = new Set<string>();
  for (const a of reply.answers) {
    if (seen.has(a.blockerId)) duplicated.add(a.blockerId);
    seen.add(a.blockerId);
    if (a.answer.trim()) answered.add(a.blockerId);
  }
  const list = (ids: Iterable<string>) => [...ids].join(", ");
  const problems: string[] = [];
  const missing = [...known].filter((id) => !seen.has(id));
  const empty = [...known].filter((id) => seen.has(id) && !answered.has(id));
  const unknown = [...seen].filter((id) => !known.has(id));
  if (missing.length) problems.push(`回答がありません: ${list(missing)}`);
  if (empty.length) problems.push(`回答が空です: ${list(empty)}`);
  if (unknown.length) problems.push(`停止に無い blockerId です: ${list(unknown)}`);
  if (duplicated.size) problems.push(`blockerId が重複しています: ${list(duplicated)}`);
  return problems.length ? problems.join(" / ") : null;
}

/**
 * まだ処理結果が無い回答を、適用する 1 件と却下するものに分ける。
 * 適用するのは、最後の停止が未解決のときの、その停止への最新の回答だけ。
 * 最新の回答が不正でも、古い回答には戻らない（人が取り消したつもりの回答を適用しないため）。
 */
export function judgeReplies(input: { runId: string; stops: StopEntry[]; replies: ReplyEntry[]; receipts: ReceiptEntry[] }): {
  apply: AcceptableReply | null;
  reject: RejectedReply[];
} {
  const { runId, stops, replies } = input;
  const byId = new Map(stops.map((s) => [s.stopId, s]));
  const last = stops.at(-1);
  const open = last && !last.closed ? last.stopId : null;
  const processed = new Set(input.receipts.map((r) => r.replyId));

  // 停止を特定できない回答は、未解決の停止への回答とみなして順序を決める
  const targetOf = (r: ReplyEntry) => (r.stopId && byId.has(r.stopId) ? r.stopId : open);
  const latest = new Map<string, string>();
  for (const r of replies) {
    const target = targetOf(r);
    if (target) latest.set(target, r.replyId); // 連番順なので、最後に残るのが最新
  }

  let apply: AcceptableReply | null = null;
  const reject: RejectedReply[] = [];
  for (const r of replies) {
    if (processed.has(r.replyId)) continue;
    const no = (reason: string) => reject.push({ replyId: r.replyId, ...(r.stopId ? { stopId: r.stopId } : {}), reason });
    const target = targetOf(r);
    const newest = target ? latest.get(target) : undefined;
    if (newest && newest !== r.replyId) {
      no(`置き換え済み: 同じ停止への新しい回答 ${newest} があります`);
      continue;
    }
    if (!r.reply.ok) {
      no(`回答の形式が不正です: ${r.reply.error}`);
      continue;
    }
    const reply = r.reply.value;
    if (reply.runId !== runId) {
      no(`runId が違います（この run: ${runId}、回答: ${reply.runId}）`);
      continue;
    }
    const entry = byId.get(reply.stopId);
    if (!entry) {
      no(`停止 ${reply.stopId} はありません${open ? `。未解決の停止は ${open} です` : ""}`);
      continue;
    }
    if (entry.closed) {
      const why = entry.closed.ok ? `（${CLOSED_REASONS[entry.closed.value.reason]}: ${entry.closed.value.reason}）` : "";
      no(`停止 ${reply.stopId} は解決済みです${why}`);
      continue;
    }
    if (reply.stopId !== open) {
      no(`停止 ${reply.stopId} は最後の停止ではありません。未解決の停止は ${open ?? "ありません"}`);
      continue;
    }
    if (!entry.stop.ok) {
      no(`停止 ${reply.stopId} の記録を読めません`);
      continue;
    }
    const problem = checkReply(entry.stop.value, reply);
    if (problem) no(problem);
    else apply = { replyId: r.replyId, reply, stop: entry.stop.value };
  }
  return { apply, reject };
}
