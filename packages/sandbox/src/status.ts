import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { indentRest, parseEventsJsonl, plainText, readStatus, type Blocker, type Phase, type RunEvent, type RunState, type Status } from "@snpa/common";

/* status.json の人向けの表示（docs/human-cli.md） */

/** heartbeat（約 30 秒ごと）がこれより新しければ、実行中とみなす */
const ALIVE_MS = 2 * 60_000;
const MAX_WARNINGS = 5;

export const isAlive = (s: Status, now = Date.now()): boolean => s.state === "running" && now - Date.parse(s.heartbeatAt) < ALIVE_MS;

export interface RunReport {
  status: Status;
  /** 直近の起動で出た警告。古い順 */
  warnings: string[];
}

/** outputDir か、その親（runs/issue-12 など）から読む。読めなければ理由を例外で返す。 */
export function loadReport(dir: string): RunReport {
  const outputDir = [dir, join(dir, "out")].find((d) => existsSync(join(d, "status.json")));
  if (!outputDir) throw new Error(`status.json がありません: ${dir}`);
  const status = readStatus(outputDir);
  if (!status) throw new Error(`status.json が壊れているか、契約に合っていません: ${join(outputDir, "status.json")}`);
  return { status, warnings: readWarnings(join(outputDir, "events.jsonl")) };
}

function readWarnings(path: string): string[] {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? [] : [`events.jsonl を読めません: ${(e as Error).message}`];
  }
  const { events } = parseEventsJsonl(text);
  // events.jsonl は起動をまたいで追記される
  const latest = events.slice(events.map((e) => e.type).lastIndexOf("run_started") + 1);
  return latest.flatMap((e) => (e.type === "log" && e.level === "warn" ? [e.message] : []));
}

const PHASE: Record<Phase, string> = { spec_analysis: "仕様分析", test_impl: "テストの実装", prod_impl: "実装", review: "レビュー", finalize: "push と PR の作成" };
const STATE: Record<RunState, string> = {
  running: "実行中です",
  succeeded: "完了しました",
  failed: "失敗しました",
  loop_exceeded: "ループの上限で止まっています",
  blocked: "不明点があり、止まっています",
  cancelled: "中断されました",
};

const pad2 = (n: number) => String(n).padStart(2, "0");

function clock(iso: string): string {
  const d = new Date(iso);
  return `${d.getMonth() + 1}/${d.getDate()} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function duration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const [h, m] = [Math.floor(s / 3600), Math.floor(s / 60) % 60];
  return [h > 0 && `${h} 時間`, (h > 0 || m > 0) && `${m} 分`, h === 0 && `${s % 60} 秒`].filter(Boolean).join(" ");
}

function branchLine({ branch, headSha, pushedSha }: Status): string {
  const push = pushedSha === null ? "この起動では push していません" : pushedSha === headSha ? "push 済み" : `${pushedSha.slice(0, 7)} まで push 済み`;
  return `${branch}（${headSha?.slice(0, 7) ?? "コミット不明"}、${push}）`;
}

function blockerLines(b: Blocker, i: number): string[] {
  return [
    `  ${i + 1}. ${indentRest(b.question, 5)}`,
    ...(b.evidence.trim() ? [`     根拠: ${indentRest(b.evidence, 11)}`] : []),
    ...(b.impact.trim() ? [`     影響: ${indentRest(b.impact, 11)}`] : []),
    ...b.options.map((o) => `     案:   ${indentRest([o.label, o.description].filter(Boolean).join(" — "), 11)}`),
  ];
}

export function formatReport({ status: s, warnings }: RunReport, now = Date.now()): string {
  const stale = s.state === "running" && !isAlive(s, now);
  const time = s.finishedAt
    ? `${duration(Date.parse(s.finishedAt) - Date.parse(s.startedAt))}（${clock(s.finishedAt)} に終了）`
    : `${clock(s.startedAt)} に開始（最後の更新は ${duration(now - Date.parse(s.heartbeatAt))}前）`;
  const lines = [
    `${s.runId}  ${stale ? "応答がありません。強制終了されたか、止まっています" : STATE[s.state]}（${s.state}）`,
    `  フェーズ   ${s.phase ? PHASE[s.phase] : "準備"}（ループ ${s.loop.current}/${s.loop.max}）`,
    `  ブランチ   ${branchLine(s)}`,
    `  時間       ${time}`,
  ];
  if (s.pr) lines.push(`  PR         ${s.pr.url}`);
  if (s.error) lines.push("", `エラー（${s.error.code}、${s.error.retryable ? "再試行できます" : "再試行しても直りません"}）`, `  ${indentRest(s.error.message, 2)}`);
  if (s.blockers.length > 0) lines.push("", `確認したいこと（${s.blockers.length} 件）`, ...s.blockers.flatMap(blockerLines));
  if (s.lastReview) {
    const { verdict, openFindings, summary } = s.lastReview;
    lines.push("", `最後のレビュー（${verdict === "approve" ? "承認" : `必ず直す指摘が ${openFindings} 件`}）`);
    if (summary.trim()) lines.push(`  ${indentRest(summary, 2)}`);
  }
  if (warnings.length > 0) {
    const hidden = warnings.length - MAX_WARNINGS;
    lines.push("", `警告（${warnings.length} 件${hidden > 0 ? `。新しい ${MAX_WARNINGS} 件だけを表示` : ""}）`);
    lines.push(...warnings.slice(-MAX_WARNINGS).map((w) => `  - ${indentRest(w, 4)}`));
  }
  return plainText(lines.join("\n"));
}

/** 実行中の表示。出さないイベントは null */
export function formatEvent(e: RunEvent): string | null {
  const text = eventText(e);
  if (text === null) return null;
  const d = new Date(e.ts);
  return plainText(`${[d.getHours(), d.getMinutes(), d.getSeconds()].map(pad2).join(":")}  ${indentRest(text, 10)}`);
}

function eventText(e: RunEvent): string | null {
  switch (e.type) {
    case "phase_started": return `${PHASE[e.phase]}を始めます${e.loop > 0 ? `（ループ ${e.loop}）` : ""}`;
    case "phase_finished": return `${PHASE[e.phase]}が${e.ok ? "終わりました" : "失敗しました"}（${duration(e.durationMs)}）`;
    case "review_result": return `レビュー: ${e.verdict === "approve" ? "承認" : `必ず直す指摘が ${e.openFindings} 件`}`;
    case "pushed": return `push しました: ${e.branch}（${e.sha.slice(0, 7)}）`;
    case "pr_created": return `PR を作りました: ${e.url}`;
    case "spec_commit": return `指示書をコミットしました: ${e.files.join(", ")}（${e.sha.slice(0, 7)}）`;
    case "log": return e.level === "warn" ? `警告: ${e.message}` : e.level === "info" ? e.message : null;
    default: return null; // run の始まりと終わりは別に表示する。テストの結果は、コマンドの入った log で出る
  }
}

/** run --spec の後に、人がすること。オーケストレーターの run には当てはまらない。 */
export function nextSteps({ state, branch, error }: Status, { specPath, outputDir, issueId }: { specPath: string; outputDir: string; issueId?: string }): string {
  /** 人が指示を直す場所 */
  const spec = issueId === undefined ? `手元の ${specPath} ` : `issue #${issueId} の本文`;
  const again = "同じコマンドをもう一度実行してください";
  const log = `コンテナの出力: ${join(outputDir, "cli.log")}`;
  const steps: Record<RunState, string[]> = {
    running: [],
    succeeded: [`PR をレビューしてください。直したいことがあれば、${spec}を直して、同じコマンドを実行すると、同じ PR に積まれます`, `終わったら片付けてください: snpa clean --output-dir ${shellQuote(outputDir)}`],
    blocked: [`${spec}に答えを書き足して、${again}`],
    loop_exceeded: [`残った指摘を見て、${spec}を直すか、${branch} に修正を push してから、${again}`],
    failed: [error?.retryable ? `続きから動かすには、${again}` : `エラーの原因を直してから、${again}`, log],
    cancelled: [`続きから動かすには、${again}`],
  };
  return plainText(["次にすること", ...steps[state].map((s) => `  ${s}`)].join("\n"));
}

export const shellQuote = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`);
