/**
 * 停止の一覧表示と回答の書き込み（`factory` コマンドができるまでの代わり）。
 * stops/ と receipts/ を読み、replies/ に書くだけで、オーケストレーターや GitHub には触れない。仕様: docs/human-loop.md
 */
import { accessSync, constants } from "node:fs";
import { userInfo } from "node:os";
import { parseArgs } from "node:util";
import { Reply, SCHEMA_VERSION, isTty, plainText, readReceipts, readReplies, readStops, useColor, writeReply, type StopEntry } from "@snpa/common";
import { formatStops, type StopView } from "./reply-view.js";
import { isProjectsDir, projectsDirMessage, type ProjectRoots } from "./projects.js";
import { checkReply } from "./orchestrator/replies.js";
import { listRunIds, runDir } from "./orchestrator/state.js";

const USAGE = `usage:
  snpa reply <runsRoot>                      未解決の停止と回答案を表示する
  snpa reply <runsRoot> <runId> resume [...]  再開する
  snpa reply <runsRoot> <runId> abort         中止する
  snpa reply --all [--projects-dir <dir>]    snpa start --all の全プロジェクトの未解決の停止を表示する（表示だけ）

resume のオプション:
  --use-draft                 AI の回答案をそのまま使う（--answer で上書きできる）
  --answer <blockerId>=<回答>  質問ごとの回答（複数指定可）
  --instructions <指示>        進め方の指示
共通:
  --by <名前>                 回答者（既定: OS のユーザー名）`;

/**
 * 端末への出力は、一覧（reply-view.ts）を除き、エラーも含めてすべてここを通す（console を直接使わない）。
 * 停止の内容や却下の理由だけでなく、記録を読めないときのエラーにも、AI の書いた文が入るため。
 */
function print(text: string, to: "log" | "error" = "log"): void {
  console[to](plainText(text));
}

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

/** 一覧の 1 件。未解決の停止が無ければ null */
function stopView(runsRoot: string, runId: string): StopView | null {
  const dir = runDir(runsRoot, runId);
  const entry = openStop(dir);
  if (!entry) return null;
  // この停止への（停止を特定できないものも含む）最新の回答の状態
  const last = readReplies(dir).filter((r) => r.stopId === entry.stopId || r.stopId === null).at(-1);
  let latest: StopView["latest"] = null;
  if (last) {
    const receipt = readReceipts(dir).find((r) => r.replyId === last.replyId)?.receipt;
    const rejected = Boolean(receipt?.ok && receipt.value.result === "rejected");
    const state = !receipt ? "未処理" : !receipt.ok ? "処理済み" : rejected ? `却下: ${receipt.value.reason ?? ""}` : "適用済み";
    latest = { replyId: last.replyId, state, rejected };
  }
  return { runsRoot, runId, stopId: entry.stopId, stop: entry.stop, draft: entry.draft?.ok ? entry.draft.value : null, latest };
}

function printStops(views: StopView[]): void {
  if (!views.length) return print("未解決の停止はありません");
  // 色の指定が取り除かれないように、print は通さない（formatStops が文ごとに plainText を通す）
  console.log(formatStops(views, { color: useColor(), columns: isTty() ? process.stdout.columns : undefined }));
}

function show(runsRoot: string): void {
  printStops(listRunIds(runsRoot).flatMap((runId) => stopView(runsRoot, runId) ?? []));
}

/** 中に入れなければ例外。入れないと、中のファイルが無いように見え、停止が無いことになるため。無いだけなら何もしない */
function assertEnterable(dir: string): void {
  try {
    accessSync(dir, constants.X_OK);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
}

/** 全プロジェクトの一覧。1 つのプロジェクトや run を読めなくても、残りは表示する */
function showAll(roots: { name: string; dir: string }[], notes: string[]): void {
  const views: StopView[] = [];
  const problems = [...notes];
  const reason = (e: unknown) => (e as NodeJS.ErrnoException).code ?? (e as Error).name;
  for (const { name, dir } of roots) {
    try {
      assertEnterable(dir);
      for (const runId of listRunIds(dir)) {
        try {
          assertEnterable(runDir(dir, runId));
          const view = stopView(dir, runId);
          if (view) views.push({ ...view, project: name });
        } catch (e) {
          problems.push(`⚠️ ${name}/${runId}  記録を読めません（${reason(e)}）`);
        }
      }
    } catch (e) {
      problems.push(`⚠️ ${name}  runsRoot を読めません（${reason(e)}）`);
    }
  }
  for (const problem of problems) print(problem);
  printStops(views);
}

/** 終了コードを返す。入力の誤りは、理由を表示してその場で 1 で終了する */
export function reply(argv: string[], { projectRoots }: { projectRoots?: ProjectRoots } = {}): number {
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
        all: { type: "boolean", default: false },
        "projects-dir": { type: "string" },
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
  if (values.all) {
    if (positionals.length || values["use-draft"] || values.answer.length || values.instructions !== undefined || values.by !== undefined) {
      fail(`--all は表示だけです。<runsRoot> や回答のオプションと一緒に使えません。回答は、snpa reply --all の「答えるには」のコマンドで書いてください\n\n${USAGE}`);
    }
    if (!projectRoots) fail(USAGE);
    const read = projectRoots(values["projects-dir"]);
    if ("error" in read) fail(read.error);
    showAll(read.roots, read.notes);
    return 0;
  }
  if (values["projects-dir"] !== undefined) fail(`--projects-dir は、--all と一緒に指定してください\n\n${USAGE}`);
  if (!runsRoot || extra.length) fail(USAGE);
  if (isProjectsDir(runsRoot)) fail(projectsDirMessage("reply", runsRoot));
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
