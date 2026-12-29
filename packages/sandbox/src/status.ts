import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { indentRest, parseEventsJsonl, plainText, readStatus, type Blocker, type Phase, type RunEvent, type RunState, type Status } from "@snpa/common";
import type { Redact } from "./redact.js";

/* status.json の人向けの表示（docs/human-cli.md） */

/** heartbeat（約 30 秒ごと）がこれより新しければ、実行中とみなす */
const ALIVE_MS = 2 * 60_000;
const MAX_WARNINGS = 5;
const STALE = "応答がありません。強制終了されたか、止まっています";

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

export const PHASE: Record<Phase, string> = { spec_analysis: "仕様分析", test_impl: "テストの実装", prod_impl: "実装", review: "レビュー", finalize: "push と PR の作成" };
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

export function duration(ms: number): string {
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
    `${s.runId}  ${stale ? STALE : STATE[s.state]}（${s.state}）`,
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

/* 出来事の表示（run --spec の実行中と、status --follow） */

type Kind = "start" | "success" | "failure" | "expected" | "warning" | "question" | "plain";

/** 色は、決まった値だけを付ける */
const COLOR: Record<Kind, number> = { start: 34, success: 32, failure: 31, expected: 90, warning: 33, question: 33, plain: 90 };

const START_SYMBOL: Record<Phase, string> = { spec_analysis: "🔍", test_impl: "🧪", prod_impl: "🔨", review: "👀", finalize: "📦" };

const time = (iso: string) => {
  const d = new Date(iso);
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map(pad2).join(":");
};

export interface EventLineOptions {
  redact: Redact;
  color: boolean;
}

/** 端末にだけ色を付ける。NO_COLOR があれば付けない */
export const useColor = () => Boolean(process.stdout.isTTY) && process.env.NO_COLOR === undefined;

/** 時刻と記号の付いた 1 件。AI の書いた文の制御文字と秘密情報を除いてから、色を付ける */
function line(ts: string, symbol: string, kind: Kind, text: string, { redact, color }: EventLineOptions): string {
  // 記号は 2 桁の幅。記号の無い行も、文の始まりを揃える
  const body = redact(plainText(`${time(ts)} ${symbol || "  "} ${indentRest(text, 12)}`));
  return color ? body.split("\n").map((l) => `\x1b[${COLOR[kind]}m${l}\x1b[39m`).join("\n") : body;
}

export const staleLine = (now: Date, options: EventLineOptions): string =>
  line(now.toISOString(), "⚠️", "warning", STALE, options);

/**
 * 出来事を順に渡すと、表示する文を返す。出さないイベントは null。
 * 直前までのフェーズを覚えておく（テストを書いた直後の失敗は、想定どおり）。
 */
export function createEventFormatter(outputDir: string, options: EventLineOptions): (e: RunEvent) => string | null {
  let phase: Phase | null = null;
  const describe = (e: RunEvent): [symbol: string, kind: Kind, text: string] | null => {
    switch (e.type) {
      case "phase_started": return [START_SYMBOL[e.phase], "start", `${PHASE[e.phase]}${e.loop > 0 ? `（ループ ${e.loop}）` : ""}`];
      case "phase_finished": return e.ok
        ? ["✅", "success", `${PHASE[e.phase]}（${duration(e.durationMs)}）`]
        : ["❌", "failure", `${PHASE[e.phase]}が失敗しました（${duration(e.durationMs)}）`];
      case "tests_ran": {
        const reason = e.timedOut ? "（時間切れ）" : !e.ok && e.exitCode !== undefined ? `（終了コード ${e.exitCode}）` : "";
        const result = `テスト: ${e.ok ? "成功" : "失敗"}${reason}${e.command === undefined ? "" : `: ${e.command}`}`;
        if (e.ok) return ["✅", "success", result];
        // ループ 0 は実装を始める前の確認なので、失敗は想定外
        if (phase === "test_impl" && e.loop > 0) return ["🥚", "expected", `${result}\n実装前なので想定どおり`];
        return ["❌", "failure", `${result}\n詳しい出力: ${join(outputDir, "cli.log")}`];
      }
      case "review_result": return e.verdict === "approve"
        ? ["🎉", "success", "レビュー: 承認"]
        : ["🧐", "warning", `レビュー: 必ず直す指摘が ${e.openFindings} 件`];
      case "pushed": return ["🚀", "success", `push しました: ${e.branch}（${e.sha.slice(0, 7)}）`];
      case "pr_created": return ["🍺", "success", `PR を作りました: ${e.url}`];
      case "spec_commit": return ["📝", "success", `指示書をコミットしました: ${e.files.join(", ")}（${e.sha.slice(0, 7)}）`];
      case "blocked": return ["🙋", "question", `質問があるので止まります: ${e.blockerIds.join(", ")}`];
      case "error": return ["💥", "failure", `エラー（${e.error.code}）: ${e.error.message}`];
      case "log":
        if (e.level === "error") return ["❌", "failure", `エラー: ${e.message}`];
        if (e.level === "warn") return ["⚠️", "warning", `警告: ${e.message}`];
        return e.level === "info" ? ["", "plain", e.message] : null;
      default: return null; // run の始まりと終わりは別に表示する
    }
  };
  return (e) => {
    if (e.type === "run_started" || e.type === "phase_finished") phase = null;
    else if (e.type === "phase_started") phase = e.phase;
    const described = describe(e);
    return described && line(e.ts, ...described, options);
  };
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
