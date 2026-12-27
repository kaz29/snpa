import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEventsJsonl, readStatus, type Blocker, type Phase, type RunState, type Status } from "@agent-sandbox/common";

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

/** 端末の表示を操作する制御文字と、文字の並びを入れ替える文字を取り除く。AI の書いた文が入るため。 */
const plain = (text: string) =>
  text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "");

const indent = (text: string, width: number) => text.trim().replaceAll("\n", `\n${" ".repeat(width)}`);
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
    `  ${i + 1}. ${indent(b.question, 5)}`,
    ...(b.evidence.trim() ? [`     根拠: ${indent(b.evidence, 11)}`] : []),
    ...(b.impact.trim() ? [`     影響: ${indent(b.impact, 11)}`] : []),
    ...b.options.map((o) => `     案:   ${indent([o.label, o.description].filter(Boolean).join(" — "), 11)}`),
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
  if (s.error) lines.push("", `エラー（${s.error.code}、${s.error.retryable ? "再試行できます" : "再試行しても直りません"}）`, `  ${indent(s.error.message, 2)}`);
  if (s.blockers.length > 0) lines.push("", `確認したいこと（${s.blockers.length} 件）`, ...s.blockers.flatMap(blockerLines));
  if (s.lastReview) {
    const { verdict, openFindings, summary } = s.lastReview;
    lines.push("", `最後のレビュー（${verdict === "approve" ? "承認" : `必ず直す指摘が ${openFindings} 件`}）`);
    if (summary.trim()) lines.push(`  ${indent(summary, 2)}`);
  }
  if (warnings.length > 0) {
    const hidden = warnings.length - MAX_WARNINGS;
    lines.push("", `警告（${warnings.length} 件${hidden > 0 ? `。新しい ${MAX_WARNINGS} 件だけを表示` : ""}）`);
    lines.push(...warnings.slice(-MAX_WARNINGS).map((w) => `  - ${indent(w, 4)}`));
  }
  return plain(lines.join("\n"));
}
