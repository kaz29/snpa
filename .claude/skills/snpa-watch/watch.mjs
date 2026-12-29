// run の記録を見張り、人に伝える変化を 1 行ずつ出す。読むだけで、何も書かない。
//   node .claude/skills/snpa-watch/watch.mjs <runsRoot> [--since <ISO 時刻>]
// AI の書いた文（質問や理由）は出さない。この出力は見張る Claude への通知になるので、指示のように読める文を混ぜないため。
import { existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { register } from "tsx/esm/api";

register();
const { plainText, readReceipts, readReplies, readStatus, readStops } = await import("../../../packages/common/src/index.ts");
const { listRunIds, runDir } = await import("../../../packages/orchestrator/src/orchestrator/state.ts");
const { isAlive } = await import("../../../packages/sandbox/src/status.ts");

const INTERVAL_MS = 2_000;
const REPLY_WAIT_MS = 2 * 60_000;

const fail = (message) => {
  console.error(plainText(message));
  process.exit(1);
};

let args;
try {
  args = parseArgs({ allowPositionals: true, options: { since: { type: "string" } } });
} catch (e) {
  fail(e.message);
}
const [runsRoot, ...extra] = args.positionals;
if (!runsRoot || extra.length) fail("usage: watch.mjs <runsRoot> [--since <ISO 時刻>]");
if (!existsSync(runsRoot)) fail(`runsRoot がありません: ${runsRoot}`);
const startedAt = new Date().toISOString();
const since = Date.parse(args.values.since ?? startedAt);
if (Number.isNaN(since)) fail(`--since は ISO 形式の時刻で指定してください: ${args.values.since}`);

/**
 * 今の記録から分かることを [区別するための名前, 文, 起きた時刻] で返す。
 * 時刻があるものは済んだ出来事で、起動時には --since より後のものだけを知らせる。無いものは今も続いている状態
 */
function* facts(dir) {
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
    const detail = kind === "blocked" ? `、質問 ${blockers.length} 件、${open.draft ? "回答案あり" : "回答案はまだ無い"}` : "";
    const isNew = !seen.has(`${dir} stop ${uid}`);
    yield [`stop ${uid}`, `停止 ${open.stopId}（${kind}${detail}）`];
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

const seen = new Set();
console.log(`監視開始 ${startedAt}`);
for (let first = true; ; first = false) {
  if (!existsSync(runsRoot)) fail(`runsRoot が無くなりました: ${runsRoot}`);
  for (const runId of listRunIds(runsRoot)) {
    const dir = runDir(runsRoot, runId);
    const tell = (key, text, at) => {
      if (seen.has(`${dir} ${key}`)) return;
      seen.add(`${dir} ${key}`);
      if (text && !(first && at && Date.parse(at) < since)) console.log(`${runId}: ${plainText(text).replaceAll("\n", " ")}`);
    };
    try {
      for (const fact of facts(dir)) tell(...fact);
    } catch (e) {
      tell(`error ${e.code}`, `記録を読めない（${e.code ?? e.name}）`);
    }
  }
  await sleep(INTERVAL_MS);
}
