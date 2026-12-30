/**
 * run の記録を見張り、人に伝える変化を 1 行ずつ出す（snpa watch）。読むだけで、何も書かない。
 * AI の書いた文（質問や理由）は出さない。この出力は見張る Claude への通知になるので、指示のように読める文を混ぜないため。
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { isAlive, plainText, readOrchestratorEvents, readReceipts, readReplies, readStatus, readStops } from "@snpa/common";
import { listRunIds, runDir } from "./orchestrator/state.js";

const USAGE = `usage: snpa watch <runsRoot> [--since <ISO 時刻>]
  run の記録を見張り、停止や完了などの変化を 1 行ずつ出す。読むだけで、何も書かない。Ctrl+C で終わる
  --since <ISO 時刻>  起動時に、この時刻より後に済んだ出来事も知らせる（既定: 起動した時刻）`;

const INTERVAL_MS = 2_000;
const REPLY_WAIT_MS = 2 * 60_000;

/** [区別するための名前, 文, 起きた時刻]。文が null なら、知らせずに済んだことにする */
type Fact = [key: string, text: string | null, at?: string];

/**
 * 回答案がまだ無い停止の、作成の状況。作れなかった（failed）、往復の上限で作らない（skipped）、それ以外（pending）。
 * proposal_round_limit には stopId が無く、停止を書く前に記録されるので、前の停止の記録より後のものだけを見る
 */
function draftProgress(dir: string, stopId: string): "failed" | "skipped" | "pending" {
  const events = readOrchestratorEvents(dir);
  const draft = events.filter((e) => (e.type === "draft_started" || e.type === "draft_written" || e.type === "draft_failed") && e.stopId === stopId).at(-1);
  if (draft) return draft.type === "draft_failed" ? "failed" : "pending";
  const recorded = events.findIndex((e) => e.type === "stop_recorded" && e.stopId === stopId);
  const before = recorded < 0 ? events : events.slice(0, recorded);
  const since = before.slice(before.map((e) => e.type).lastIndexOf("stop_recorded") + 1);
  return since.some((e) => e.type === "proposal_round_limit") ? "skipped" : "pending";
}

const DRAFT_TEXT = { failed: "回答案は作れなかった", skipped: "回答案なし", pending: "回答案はまだ無い" };

/**
 * 今の記録から分かることを [区別するための名前, 文, 起きた時刻] で返す。
 * 時刻があるものは済んだ出来事で、起動時には --since より後のものだけを知らせる。無いものは今も続いている状態
 */
function* facts(dir: string, seen: Set<string>): Generator<Fact> {
  const stops = readStops(dir);
  const last = stops.at(-1);
  const open = last && !last.closed ? last : null;
  const replies = readReplies(dir);
  const receipts = readReceipts(dir);

  for (const { stopId, closed } of stops) {
    // 回答による解決は、回答の適用として知らせる
    if (closed?.ok && !["resumed", "aborted"].includes(closed.value.reason)) {
      yield [`closed ${stopId} ${closed.value.closedAt}`, `停止 ${stopId} は解決済み（${closed.value.reason}）`, closed.value.closedAt];
    }
  }
  for (const { replyId, receipt } of receipts) {
    if (!receipt.ok) {
      yield [`receipt ${replyId}`, `回答 ${replyId} の処理結果を読めない`];
      continue;
    }
    const { result, processedAt } = receipt.value;
    const reply = replies.find((r) => r.replyId === replyId)?.reply;
    const text = result === "rejected" ? `回答 ${replyId} は却下` : `回答 ${replyId} を適用${reply?.ok ? `（${reply.value.action}）` : ""}`;
    yield [`receipt ${replyId} ${processedAt}`, text, processedAt];
  }

  if (open && !open.stop.ok) yield [`stop ${open.stopId}`, `停止 ${open.stopId} の記録を読めない`];
  if (open?.stop.ok) {
    const { uid, kind, blockers } = open.stop.value;
    const progress = kind === "blocked" && !open.draft ? draftProgress(dir, open.stopId) : null;
    const detail = kind === "blocked" ? `、質問 ${blockers.length} 件、${progress ? DRAFT_TEXT[progress] : "回答案あり"}` : "";
    const isNew = !seen.has(`${dir} stop ${uid}`);
    yield [`stop ${uid}`, `停止 ${open.stopId}（${kind}${detail}）`];
    // 停止と同時に見つけた失敗は、上の行で伝わる
    if (progress === "failed") yield [`draft failed ${uid}`, isNew ? null : `停止 ${open.stopId} の回答案を作れなかった`];
    // 停止と同時に見つけた回答案は、上の行で伝わる
    if (open.draft) yield [`draft ${uid}`, isNew ? null : `停止 ${open.stopId} の回答案ができた`];
  }
  const latest = replies.filter((r) => open && (r.stopId === open.stopId || r.stopId === null)).at(-1);
  if (latest?.reply.ok && !receipts.some((r) => r.replyId === latest.replyId) && Date.now() - Date.parse(latest.reply.value.createdAt) > REPLY_WAIT_MS) {
    yield [`waiting ${latest.replyId}`, `回答 ${latest.replyId} が 2 分以上処理されていない（snpa start が動いていないか、同時実行数に空きが無い）`];
  }

  const status = readStatus(join(dir, "out"));
  if (!status) {
    if (existsSync(join(dir, "out", "status.json"))) yield ["status", "status.json を読めない"];
  } else if (status.state === "succeeded") {
    const at = status.finishedAt ?? status.updatedAt;
    yield [`done ${at}`, `完了 ${status.pr?.url ?? "（PR なし）"}`, at];
  } else if (status.state === "running" && !open && !isAlive(status)) {
    yield [`stale ${status.heartbeatAt}`, `応答なし（最後の応答 ${status.heartbeatAt}。強制終了か、マシンのスリープ）`];
  }
}

/** 見張れなくなったら終了コードを返す。使い方と場所の誤りは 1 */
export async function watch(argv: string[]): Promise<number> {
  const fail = (message: string) => {
    console.error(plainText(message));
    return 1;
  };
  let args;
  try {
    args = parseArgs({ args: argv, allowPositionals: true, options: { since: { type: "string" }, help: { type: "boolean", short: "h", default: false } } });
  } catch (e) {
    return fail(`${(e as Error).message}\n\n${USAGE}`);
  }
  const { values, positionals: [runsRoot, ...extra] } = args;
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  if (!runsRoot || extra.length) return fail(USAGE);
  if (!existsSync(runsRoot)) return fail(`runsRoot がありません: ${runsRoot}`);
  const startedAt = new Date().toISOString();
  const since = Date.parse(values.since ?? startedAt);
  if (Number.isNaN(since)) return fail(`--since は ISO 形式の時刻で指定してください: ${values.since}`);

  const seen = new Set<string>();
  console.log(`監視開始 ${startedAt}`);
  for (let first = true; ; first = false) {
    if (!existsSync(runsRoot)) return fail(`runsRoot が無くなりました: ${runsRoot}`);
    for (const runId of listRunIds(runsRoot)) {
      const dir = runDir(runsRoot, runId);
      const tell = (...[key, text, at]: Fact) => {
        if (seen.has(`${dir} ${key}`)) return;
        seen.add(`${dir} ${key}`);
        if (text && !(first && at && Date.parse(at) < since)) console.log(`${runId}: ${plainText(text).replaceAll("\n", " ")}`);
      };
      try {
        for (const fact of facts(dir, seen)) tell(...fact);
      } catch (e) {
        const { code, name } = e as NodeJS.ErrnoException;
        tell(`error ${code}`, `記録を読めない（${code ?? name}）`);
      }
    }
    await sleep(INTERVAL_MS);
  }
}
