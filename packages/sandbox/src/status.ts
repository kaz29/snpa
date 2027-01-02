import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { EVENT_COLOR, clockTime, colorLines, eventText, indentRest, isAlive, parseEventsJsonl, loadStatus, plainText, shellQuote, CHECK_SNPA_VERSIONS, StatusUnreadableError, t, type Blocker, type Phase, type RunEvent, type RunState, type Status } from "@snpa/common";
import type { Redact } from "./redact.js";

/* status.json の人向けの表示（docs/human-cli.md） */

const MAX_WARNINGS = 5;
const STALE = t("応答がありません。強制終了されたか、止まっています", "Not responding. It was killed or has stalled");

export { isAlive };

export interface RunReport {
  status: Status;
  /** 直近の起動で出た警告。古い順 */
  warnings: string[];
}

/** outputDir か、その親（runs/issue-12 など）から読む。読めなければ理由を例外で返す。 */
export function loadReport(dir: string): RunReport {
  const outputDir = [dir, join(dir, "out")].find((d) => existsSync(join(d, "status.json")));
  if (!outputDir) throw new Error(t(`status.json がありません: ${dir}`, `status.json does not exist: ${dir}`));
  let status: Status | null = null;
  let reason = "";
  try {
    status = loadStatus(outputDir);
  } catch (e) {
    if (!(e instanceof StatusUnreadableError)) throw e;
    reason = t(`\n理由: ${e.reason}\n${CHECK_SNPA_VERSIONS}`, `\nReason: ${e.reason}\n${CHECK_SNPA_VERSIONS}`);
  }
  if (!status) throw new Error(t(`status.json が壊れているか、契約に合っていません: ${join(outputDir, "status.json")}${reason}`, `status.json is broken or does not match the contract: ${join(outputDir, "status.json")}${reason}`));
  return { status, warnings: readWarnings(join(outputDir, "events.jsonl")) };
}

function readWarnings(path: string): string[] {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? [] : [t(`events.jsonl を読めません: ${(e as Error).message}`, `Cannot read events.jsonl: ${(e as Error).message}`)];
  }
  const { events } = parseEventsJsonl(text);
  // events.jsonl は起動をまたいで追記される
  const latest = events.slice(events.map((e) => e.type).lastIndexOf("run_started") + 1);
  return latest.flatMap((e) => (e.type === "log" && e.level === "warn" ? [e.message] : []));
}

export const PHASE: Record<Phase, string> = {
  spec_analysis: t("仕様分析", "spec analysis"),
  test_impl: t("テストの実装", "test implementation"),
  prod_impl: t("実装", "implementation"),
  review: t("レビュー", "review"),
  finalize: t("push と PR の作成", "push and PR creation"),
};
const STATE: Record<RunState, string> = {
  running: t("実行中です", "Running"),
  succeeded: t("完了しました", "Completed"),
  failed: t("失敗しました", "Failed"),
  loop_exceeded: t("ループの上限で止まっています", "Stopped at the loop limit"),
  blocked: t("不明点があり、止まっています", "Stopped on unclear points"),
  cancelled: t("中断されました", "Cancelled"),
};

const pad2 = (n: number) => String(n).padStart(2, "0");

function clock(iso: string): string {
  const d = new Date(iso);
  return `${d.getMonth() + 1}/${d.getDate()} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function duration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const [h, m] = [Math.floor(s / 3600), Math.floor(s / 60) % 60];
  return [h > 0 && t(`${h} 時間`, `${h}h`), (h > 0 || m > 0) && t(`${m} 分`, `${m}m`), h === 0 && t(`${s % 60} 秒`, `${s % 60}s`)].filter(Boolean).join(" ");
}

function branchLine({ branch, headSha, pushedSha }: Status): string {
  const push = pushedSha === null ? t("この起動では push していません", "not pushed in this launch") : pushedSha === headSha ? t("push 済み", "pushed") : t(`${pushedSha.slice(0, 7)} まで push 済み`, `pushed up to ${pushedSha.slice(0, 7)}`);
  const head = headSha?.slice(0, 7) ?? t("コミット不明", "unknown commit");
  return t(`${branch}（${head}、${push}）`, `${branch} (${head}, ${push})`);
}

function blockerLines(b: Blocker, i: number): string[] {
  return [
    `  ${i + 1}. ${indentRest(b.question, 5)}`,
    ...(b.evidence.trim() ? [t(`     根拠: ${indentRest(b.evidence, 11)}`, `     Evidence: ${indentRest(b.evidence, 15)}`)] : []),
    ...(b.impact.trim() ? [t(`     影響: ${indentRest(b.impact, 11)}`, `     Impact:   ${indentRest(b.impact, 15)}`)] : []),
    ...b.options.map((o) => {
      const option = [o.label, o.description].filter(Boolean).join(" — ");
      return t(`     案:   ${indentRest(option, 11)}`, `     Option:   ${indentRest(option, 15)}`);
    }),
  ];
}

export function formatReport({ status: s, warnings }: RunReport, now = Date.now()): string {
  const stale = s.state === "running" && !isAlive(s, now);
  const time = s.finishedAt
    ? t(`${duration(Date.parse(s.finishedAt) - Date.parse(s.startedAt))}（${clock(s.finishedAt)} に終了）`, `${duration(Date.parse(s.finishedAt) - Date.parse(s.startedAt))} (finished at ${clock(s.finishedAt)})`)
    : t(`${clock(s.startedAt)} に開始（最後の更新は ${duration(now - Date.parse(s.heartbeatAt))}前）`, `started at ${clock(s.startedAt)} (last update ${duration(now - Date.parse(s.heartbeatAt))} ago)`);
  const state = stale ? STALE : STATE[s.state];
  const phase = s.phase ? PHASE[s.phase] : t("準備", "preparation");
  const lines = [
    t(`${s.runId}  ${state}（${s.state}）`, `${s.runId}  ${state} (${s.state})`),
    t(`  フェーズ   ${phase}（ループ ${s.loop.current}/${s.loop.max}）`, `  Phase      ${phase} (loop ${s.loop.current}/${s.loop.max})`),
    t(`  ブランチ   ${branchLine(s)}`, `  Branch     ${branchLine(s)}`),
    t(`  時間       ${time}`, `  Time       ${time}`),
  ];
  if (s.pr) lines.push(`  PR         ${s.pr.url}`);
  if (s.error) {
    const retry = s.error.retryable ? t("再試行できます", "retryable") : t("再試行しても直りません", "retrying will not fix it");
    lines.push("", t(`エラー（${s.error.code}、${retry}）`, `Error (${s.error.code}, ${retry})`), `  ${indentRest(s.error.message, 2)}`);
  }
  if (s.blockers.length > 0) lines.push("", t(`確認したいこと（${s.blockers.length} 件）`, `Questions (${s.blockers.length})`), ...s.blockers.flatMap(blockerLines));
  if (s.lastReview) {
    const { verdict, openFindings, summary } = s.lastReview;
    const result = verdict === "approve" ? t("承認", "approved") : t(`必ず直す指摘が ${openFindings} 件`, `must-fix findings: ${openFindings}`);
    lines.push("", t(`最後のレビュー（${result}）`, `Last review (${result})`));
    if (summary.trim()) lines.push(`  ${indentRest(summary, 2)}`);
  }
  if (warnings.length > 0) {
    const hidden = warnings.length - MAX_WARNINGS;
    const only = hidden > 0 ? t(`。新しい ${MAX_WARNINGS} 件だけを表示`, `; showing only the latest ${MAX_WARNINGS}`) : "";
    lines.push("", t(`警告（${warnings.length} 件${only}）`, `Warnings (${warnings.length}${only})`));
    lines.push(...warnings.slice(-MAX_WARNINGS).map((w) => `  - ${indentRest(w, 4)}`));
  }
  return plainText(lines.join("\n"));
}

/* 出来事の表示（run --spec の実行中と、status --follow） */

type Kind = "start" | "success" | "failure" | "expected" | "warning" | "question" | "plain";

const { blue, green, yellow, red, gray } = EVENT_COLOR;
const COLOR: Record<Kind, number> = { start: blue, success: green, failure: red, expected: gray, warning: yellow, question: yellow, plain: gray };

export const START_SYMBOL: Record<Phase, string> = { spec_analysis: "🔍", test_impl: "🧪", prod_impl: "🔨", review: "👀", finalize: "📦" };

export interface EventLineOptions {
  redact: Redact;
  color: boolean;
}

/** 時刻と記号の付いた 1 件。AI の書いた文の制御文字と秘密情報を除いてから、色を付ける */
function line(ts: string, symbol: string, kind: Kind, text: string, { redact, color }: EventLineOptions): string {
  const body = redact(plainText(eventText(clockTime(new Date(ts)), symbol, text)));
  return color ? colorLines(body, COLOR[kind]) : body;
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
      case "phase_started": return [START_SYMBOL[e.phase], "start", `${PHASE[e.phase]}${e.loop > 0 ? t(`（ループ ${e.loop}）`, ` (loop ${e.loop})`) : ""}`];
      case "phase_finished": return e.ok
        ? ["✅", "success", t(`${PHASE[e.phase]}（${duration(e.durationMs)}）`, `${PHASE[e.phase]} (${duration(e.durationMs)})`)]
        : ["❌", "failure", t(`${PHASE[e.phase]}が失敗しました（${duration(e.durationMs)}）`, `${PHASE[e.phase]} failed (${duration(e.durationMs)})`)];
      case "tests_ran": {
        const reason = e.timedOut ? t("（時間切れ）", " (timed out)") : !e.ok && e.exitCode !== undefined ? t(`（終了コード ${e.exitCode}）`, ` (exit code ${e.exitCode})`) : "";
        const outcome = e.ok ? t("成功", "passed") : t("失敗", "failed");
        const result = `${t("テスト", "Tests")}: ${outcome}${reason}${e.command === undefined ? "" : `: ${e.command}`}`;
        if (e.ok) return ["✅", "success", result];
        // ループ 0 は実装を始める前の確認なので、失敗は想定外
        if (phase === "test_impl" && e.loop > 0) return ["🥚", "expected", t(`${result}\n実装前なので想定どおり`, `${result}\nExpected, since it is not implemented yet`)];
        return ["❌", "failure", t(`${result}\n詳しい出力: ${join(outputDir, "cli.log")}`, `${result}\nFull output: ${join(outputDir, "cli.log")}`)];
      }
      case "review_result": return e.verdict === "approve"
        ? ["🎉", "success", t("レビュー: 承認", "Review: approved")]
        : ["🧐", "warning", t(`レビュー: 必ず直す指摘が ${e.openFindings} 件`, `Review: must-fix findings: ${e.openFindings}`)];
      case "pushed": return ["🚀", "success", t(`push しました: ${e.branch}（${e.sha.slice(0, 7)}）`, `Pushed: ${e.branch} (${e.sha.slice(0, 7)})`)];
      case "pr_created": return ["🍺", "success", t(`PR を作りました: ${e.url}`, `Created the PR: ${e.url}`)];
      case "spec_commit": return ["📝", "success", t(`指示書をコミットしました: ${e.files.join(", ")}（${e.sha.slice(0, 7)}）`, `Committed the spec: ${e.files.join(", ")} (${e.sha.slice(0, 7)})`)];
      case "blocked": return ["🙋", "question", t(`質問があるので止まります: ${e.blockerIds.join(", ")}`, `Stopping with questions: ${e.blockerIds.join(", ")}`)];
      case "error": return ["💥", "failure", t(`エラー（${e.error.code}）: ${e.error.message}`, `Error (${e.error.code}): ${e.error.message}`)];
      case "log":
        if (e.level === "error") return ["❌", "failure", t(`エラー: ${e.message}`, `Error: ${e.message}`)];
        if (e.level === "warn") return ["⚠️", "warning", t(`警告: ${e.message}`, `Warning: ${e.message}`)];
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
  const spec = issueId === undefined ? t(`手元の ${specPath} `, `your local ${specPath}`) : t(`issue #${issueId} の本文`, `the body of issue #${issueId}`);
  const again = t("同じコマンドをもう一度実行してください", "run the same command again");
  const log = t(`コンテナの出力: ${join(outputDir, "cli.log")}`, `Container output: ${join(outputDir, "cli.log")}`);
  const resume = t(`続きから動かすには、${again}`, `To resume, ${again}`);
  const steps: Record<RunState, string[]> = {
    running: [],
    succeeded: [
      t(`PR をレビューしてください。直したいことがあれば、${spec}を直して、同じコマンドを実行すると、同じ PR に積まれます`, `Review the PR. To change something, edit ${spec} and run the same command; the changes are added to the same PR`),
      t(`終わったら片付けてください: snpa clean --output-dir ${shellQuote(outputDir)}`, `Clean up when you are done: snpa clean --output-dir ${shellQuote(outputDir)}`),
    ],
    blocked: [t(`${spec}に答えを書き足して、${again}`, `Add your answers to ${spec}, then ${again}`)],
    loop_exceeded: [t(`残った指摘を見て、${spec}を直すか、${branch} に修正を push してから、${again}`, `Check the remaining findings, then either edit ${spec} or push fixes to ${branch}, and ${again}`)],
    failed: [error?.retryable ? resume : t(`エラーの原因を直してから、${again}`, `Fix the cause of the error, then ${again}`), log],
    cancelled: [resume],
  };
  return plainText([t("次にすること", "Next steps"), ...steps[state].map((s) => `  ${s}`)].join("\n"));
}
