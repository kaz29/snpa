/**
 * 停止の一覧表示と回答の書き込み（`factory` コマンドができるまでの代わり）。
 * stops/ と receipts/ を読み、replies/ に書くだけで、オーケストレーターや GitHub には触れない。仕様: docs/human-loop.md
 */
import { userInfo } from "node:os";
import { parseArgs } from "node:util";
import { Reply, SCHEMA_VERSION, indentRest, plainText, readReceipts, readReplies, readStops, writeReply, type StopEntry } from "@snpa/common";
import { checkReply } from "./orchestrator/replies.js";
import { listRunIds, runDir } from "./orchestrator/state.js";

const USAGE = `usage:
  snpa reply <runsRoot>                      未解決の停止と回答案を表示する
  snpa reply <runsRoot> <runId> resume [...]  再開する
  snpa reply <runsRoot> <runId> abort         中止する

resume のオプション:
  --use-draft                 AI の回答案をそのまま使う（--answer で上書きできる）
  --answer <blockerId>=<回答>  質問ごとの回答（複数指定可）
  --instructions <指示>        進め方の指示
共通:
  --by <名前>                 回答者（既定: OS のユーザー名）`;

/**
 * 端末への出力は、エラーも含めてすべてここを通す（console を直接使わない）。
 * 停止の内容や却下の理由だけでなく、記録を読めないときのエラーにも、AI の書いた文が入るため。
 */
function print(text: string, to: "log" | "error" = "log"): void {
  console[to](plainText(text));
}

/** AI の書いた文。2 行目以降を項目名より深く字下げし、別の質問や項目があるように見せる行を作らせない */
const quote = (text: string) => indentRest(text, 6);

function fail(message: string): never {
  print(message, "error");
  process.exit(1);
}

/** 未解決の停止。無ければ null */
function openStop(dir: string): StopEntry | null {
  const last = readStops(dir).at(-1);
  return last && !last.closed ? last : null;
}

/** 回答を待っている run（補完の候補） */
export const openRunIds = (runsRoot: string): string[] => listRunIds(runsRoot).filter((id) => openStop(runDir(runsRoot, id)));

function show(runsRoot: string): void {
  let found = false;
  for (const runId of listRunIds(runsRoot)) {
    const dir = runDir(runsRoot, runId);
    const entry = openStop(dir);
    if (!entry) continue;
    found = true;
    print(`== ${runId} / 停止 ${entry.stopId}`);
    if (!entry.stop.ok) {
      print(`停止の記録を読めません: ${quote(entry.stop.error)}\n`);
      continue;
    }
    const { value: stop } = entry.stop;
    print(`種類: ${stop.kind}（使える回答: ${stop.allowedActions.join(" / ")}）\n    ${quote(stop.message)}`);
    const proposals = new Map((entry.draft?.ok ? entry.draft.value.proposals : []).map((p) => [p.blockerId, p]));
    for (const b of stop.blockers) {
      const p = proposals.get(b.id);
      print(`\n[${quote(b.id)}] ${quote(b.question)}`);
      if (b.evidence) print(`  根拠: ${quote(b.evidence)}`);
      if (b.impact) print(`  影響: ${quote(b.impact)}`);
      for (const o of b.options) print(`  選択肢: ${quote(`${o.label} — ${o.description}`)}`);
      if (p) print(`  回答案（推測を含みます）: ${quote(p.answer) || "（なし）"}${p.rationale ? `\n  理由: ${quote(p.rationale)}` : ""}`);
    }
    // この停止への（停止を特定できないものも含む）最新の回答の状態
    const latest = readReplies(dir).filter((r) => r.stopId === entry.stopId || r.stopId === null).at(-1);
    if (latest) {
      const receipt = readReceipts(dir).find((r) => r.replyId === latest.replyId)?.receipt;
      const state = !receipt ? "未処理" : !receipt.ok ? "処理済み" : receipt.value.result === "rejected" ? `却下: ${quote(receipt.value.reason ?? "")}` : "適用済み";
      print(`\n回答 ${latest.replyId}: ${state}`);
    }
    print("");
  }
  if (!found) print("未解決の停止はありません");
}

/** 終了コードを返す。入力の誤りは、理由を表示してその場で 1 で終了する */
export function reply(argv: string[]): number {
  let args;
  try {
    args = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        "use-draft": { type: "boolean", default: false },
        answer: { type: "string", multiple: true, default: [] },
        instructions: { type: "string" },
        by: { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (e) {
    fail(`${(e as Error).message}\n\n${USAGE}`);
  }
  const { values, positionals } = args;
  const [runsRoot, runId, action, ...extra] = positionals;
  if (values.help) {
    print(USAGE);
    return 0;
  }
  if (!runsRoot || extra.length) fail(USAGE);
  if (!runId) {
    show(runsRoot);
    return 0;
  }
  if (action !== "resume" && action !== "abort") fail(USAGE);
  if (!listRunIds(runsRoot).includes(runId)) fail(`run がありません: ${runId}`);
  if (action === "abort" && (values["use-draft"] || values.answer.length || values.instructions)) fail("abort に回答や指示は付けられません");

  const dir = runDir(runsRoot, runId);
  const entry = openStop(dir);
  if (!entry) fail(`${runId} に未解決の停止はありません`);
  if (!entry.stop.ok) fail(`停止 ${entry.stopId} の記録を読めません: ${entry.stop.error}`);

  const answers = new Map<string, string>();
  if (values["use-draft"]) {
    if (!entry.draft?.ok) fail("回答案がありません。--answer で回答してください");
    for (const p of entry.draft.value.proposals) answers.set(p.blockerId, p.answer);
  }
  for (const a of values.answer) {
    const i = a.indexOf("=");
    if (i <= 0) fail(`--answer は <blockerId>=<回答> の形で指定してください: ${a}`);
    answers.set(a.slice(0, i), a.slice(i + 1));
  }
  // 表示では見えない文字を取り除くので、保存する文も同じにする。承認した人が見ていない文を、仕様や AI への指示に入れないため
  const input = {
    runId,
    createdAt: new Date().toISOString(),
    stopId: entry.stopId,
    action,
    answers: [...answers].map(([blockerId, answer]) => ({ blockerId, answer: plainText(answer) })),
    instructions: values.instructions && plainText(values.instructions),
    repliedBy: values.by ?? userInfo().username,
  } as const;
  // 却下されると分かっているものは、書く前に止める
  const parsed = Reply.safeParse({ ...input, schemaVersion: SCHEMA_VERSION });
  if (!parsed.success) fail(`回答の形式が不正です: ${parsed.error.issues.map((i) => i.message).join(" / ")}`);
  const problem = checkReply(entry.stop.value, parsed.data);
  if (problem) fail(problem);
  const { replyId } = writeReply(dir, input);
  print(`${runId}/replies/${replyId}.json を書きました（${action}）。次のポーリングで処理されます`);
  return 0;
}
