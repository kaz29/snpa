import { t } from "@snpa/common";
import type { ReceiptEntry, Reply, ReplyEntry, Stop, StopClosed, StopEntry } from "@snpa/common";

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
  resumed: t("回答で再開済み", "already resumed by a reply"),
  aborted: t("回答で中止済み", "already aborted by a reply"),
  restarted: t("`ai:ready` で仕切り直し済み", "already restarted with `ai:ready`"),
  superseded: t("新しい停止に置き換え済み", "already replaced by a newer stop"),
  issue_closed: t("issue が閉じられた", "the issue was closed"),
};

/** 停止の内容と回答を突き合わせる。問題があれば理由を返し、適用できるなら null。 */
export function checkReply(stop: Stop, reply: Reply): string | null {
  if (reply.runId !== stop.runId) return t(`runId が違います（この run: ${stop.runId}、回答: ${reply.runId}）`, `runId does not match (this run: ${stop.runId}, reply: ${reply.runId})`);
  if (!stop.allowedActions.includes(reply.action)) {
    return t(`この停止には ${reply.action} を使えません（使えるもの: ${stop.allowedActions.join(", ")}）。${
      reply.action === "resume" ? "停止理由を直してから、issue に `ai:ready` を付け直してください" : ""
    }`, `${reply.action} cannot be used for this stop (allowed: ${stop.allowedActions.join(", ")}).${reply.action === "resume" ? " Fix the cause of the stop, then add `ai:ready` to the issue again" : ""}`);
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
  if (missing.length) problems.push(t(`回答がありません: ${list(missing)}`, `Missing answers: ${list(missing)}`));
  if (empty.length) problems.push(t(`回答が空です: ${list(empty)}`, `Empty answers: ${list(empty)}`));
  if (unknown.length) problems.push(t(`停止に無い blockerId です: ${list(unknown)}`, `blockerId not in the stop: ${list(unknown)}`));
  if (duplicated.size) problems.push(t(`blockerId が重複しています: ${list(duplicated)}`, `Duplicate blockerId: ${list(duplicated)}`));
  return problems.length ? problems.join(" / ") : null;
}

export interface Judgement {
  apply: AcceptableReply | null;
  reject: RejectedReply[];
  /** apply の代わりに却下する、より新しい回答。apply が確定してから却下する（先に却下すると、反映に失敗したとき再開できなくなる） */
  displaced: RejectedReply | null;
  /** 仕様に反映済みか（reflected）を確かめないと決められない古い回答。空でなければ、最後の停止への回答は apply にも reject にも入れない */
  unchecked: AcceptableReply[];
}

/**
 * まだ処理結果が無い回答を、適用する 1 件と却下するものに分ける。
 * 適用するのは、最後の停止が未解決のときの、その停止への最新の回答だけ。
 * 最新の回答が不正でも、古い回答には戻らない（人が取り消したつもりの回答を適用しないため）。
 * 例外は、古い resume が既に仕様に反映されているとき（reflected）。二重に追記しないよう、最新が resume なら古いほうを適用する。
 *
 * reflected: リモートに反映コミットがある古い回答の replyId。無いと確かめたら null、まだ確かめていなければ undefined。
 */
export function judgeReplies(input: {
  runId: string;
  stops: StopEntry[];
  replies: ReplyEntry[];
  receipts: ReceiptEntry[];
  reflected?: string | null;
}): Judgement {
  const { runId, stops, replies, reflected } = input;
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

  /** 回答を単独で見て、適用できるか、却下の理由を返す */
  const check = (r: ReplyEntry): AcceptableReply | string => {
    if (!r.reply.ok) return t(`回答の形式が不正です: ${r.reply.error}`, `Invalid reply format: ${r.reply.error}`);
    const reply = r.reply.value;
    if (reply.runId !== runId) return t(`runId が違います（この run: ${runId}、回答: ${reply.runId}）`, `runId does not match (this run: ${runId}, reply: ${reply.runId})`);
    const entry = byId.get(reply.stopId);
    if (!entry) return t(`停止 ${reply.stopId} はありません${open ? `。未解決の停止は ${open} です` : ""}`, `There is no stop ${reply.stopId}${open ? `. The open stop is ${open}` : ""}`);
    if (entry.closed) {
      const why = entry.closed.ok ? t(`（${CLOSED_REASONS[entry.closed.value.reason]}: ${entry.closed.value.reason}）`, ` (${CLOSED_REASONS[entry.closed.value.reason]}: ${entry.closed.value.reason})`) : "";
      return t(`停止 ${reply.stopId} は解決済みです${why}`, `Stop ${reply.stopId} is already resolved${why}`);
    }
    if (reply.stopId !== open) return t(`停止 ${reply.stopId} は最後の停止ではありません。未解決の停止は ${open ?? "ありません"}`, `Stop ${reply.stopId} is not the last stop. ${open ? `The open stop is ${open}` : "There is no open stop"}`);
    if (!entry.stop.ok) return t(`停止 ${reply.stopId} の記録を読めません`, `Cannot read the record of stop ${reply.stopId}`);
    return checkReply(entry.stop.value, reply) ?? { replyId: r.replyId, reply, stop: entry.stop.value };
  };
  const rejected = (r: ReplyEntry, reason: string): RejectedReply => ({ replyId: r.replyId, ...(r.stopId ? { stopId: r.stopId } : {}), reason });
  const replaced = (r: ReplyEntry, by: string) => rejected(r, t(`置き換え済み: 同じ停止への新しい回答 ${by} があります`, `Replaced: there is a newer reply ${by} to the same stop`));

  const reject: RejectedReply[] = [];
  const older: { entry: ReplyEntry; accepted: AcceptableReply }[] = []; // 反映済みかもしれない古い回答
  let newest: ReplyEntry | null = null; // 最後の停止への最新の回答（未処理のとき）
  for (const r of replies) {
    if (processed.has(r.replyId)) continue;
    const target = targetOf(r);
    const by = target ? latest.get(target)! : r.replyId;
    if (by !== r.replyId) {
      const c = target === open ? check(r) : "";
      // 仕様に反映することがあるのは、blocked への有効な resume だけ
      if (typeof c !== "string" && c.stop.kind === "blocked" && c.reply.action === "resume") older.push({ entry: r, accepted: c });
      else reject.push(replaced(r, by));
    } else if (target && target === open) {
      newest = r;
    } else {
      const c = check(r);
      if (typeof c === "string") reject.push(rejected(r, c));
    }
  }

  const result: Judgement = { apply: null, reject, displaced: null, unchecked: [] };
  const latestReply = newest ? check(newest) : null;
  // 最新が有効な abort なら、反映済みかどうかで結果は変わらない
  const aborting = latestReply !== null && typeof latestReply !== "string" && latestReply.reply.action === "abort";
  if (older.length && reflected === undefined && !aborting) return { ...result, unchecked: older.map((o) => o.accepted) };

  const by = open ? latest.get(open)! : "";
  const kept = older.find((o) => o.accepted.replyId === reflected);
  for (const o of older) if (o !== kept) reject.push(replaced(o.entry, by));
  if (!newest || !latestReply) return result; // 最新は却下済み。kept があれば、次の有効な回答が来るまで未処理のまま残す

  if (typeof latestReply === "string") {
    const note = kept
      ? t(`。なお、回答 ${kept.accepted.replyId} は仕様に反映済みです。次に resume を書くと回答 ${kept.accepted.replyId} の内容で再開します。やめるなら abort を書いてください`, `. Note that reply ${kept.accepted.replyId} is already reflected in the spec. Writing resume next resumes with the contents of reply ${kept.accepted.replyId}. To quit, write abort`)
      : "";
    reject.push(rejected(newest, latestReply + note));
  } else if (kept && latestReply.reply.action === "resume") {
    result.apply = kept.accepted;
    result.displaced = rejected(
      newest,
      t(`回答 ${kept.accepted.replyId} が仕様に反映済みのため、そちらで再開しました。この回答の内容（instructions を含む）は使っていません。直すには仕様ドキュメントを変更してください`, `Resumed with reply ${kept.accepted.replyId}, because it is already reflected in the spec. The contents of this reply (including instructions) were not used. To change them, edit the spec document`),
    );
  } else {
    if (kept) reject.push(replaced(kept.entry, by));
    result.apply = latestReply;
  }
  return result;
}
