import { EVENT_COLOR, clockTime, colorLines, eventText, plainText, shellQuote, t } from "@snpa/common";
import type { LogLevel } from "./orchestrator/ports.js";

/* `snpa start` の端末向けの表示（docs/orchestrator.md「端末での表示」）。記号と色は、ログの種類と項目だけで決める */

export interface LogEntry {
  level: LogLevel;
  message: string;
  /** JSON にする前の meta。停止のログでは message（停止の理由）を持つので、ログの message と分けて受け取る */
  meta?: Record<string, unknown>;
  /** --all のときのプロジェクト名 */
  project?: string;
  /** そのプロジェクトの設定の値。停止の表示に使う */
  runsRoot?: string;
  readyLabel?: string;
}

type Meta = Record<string, unknown>;
type Style = [symbol: string, color: number];

const WAITING: Style = ["👂", EVENT_COLOR.blue];
const STARTED: Style = ["🔨", EVENT_COLOR.blue];
const SUCCEEDED: Style = ["🍺", EVENT_COLOR.green];
const STOPPED: Style = ["🙋", EVENT_COLOR.yellow];
const DRAFTING: Style = ["💭", EVENT_COLOR.blue];
const DRAFTED: Style = ["💡", EVENT_COLOR.yellow];
const ENDED: Style = ["🚫", EVENT_COLOR.gray];
const BY_LEVEL: Record<LogLevel, Style> = {
  debug: ["", EVENT_COLOR.gray],
  info: ["", EVENT_COLOR.gray],
  warn: ["⚠️", EVENT_COLOR.yellow],
  error: ["❌", EVENT_COLOR.red],
};

/** 同じログを、次に出すまでの時間 */
const REPEAT_MS = 10 * 60_000;

interface Rule {
  text: (meta: Meta, entry: LogEntry) => string;
  style?: Style;
  /** 次の確認でまた試すので、確認のたびに同じものが出うる */
  repeat?: boolean;
}

const str = (v: unknown): string => (typeof v === "string" ? v : (JSON.stringify(v) ?? String(v)));
const rule = (text: string | Rule["text"], style?: Style): Rule => ({ text: typeof text === "string" ? () => text : text, style });
const repeated = (text: string | Rule["text"]): Rule => ({ ...rule(text), repeat: true });
const retried = (what: string | Rule["text"]): Rule =>
  repeated((m, e) => {
    const text = typeof what === "string" ? what : what(m, e);
    return t(`${text}。あとでやり直します`, `${text}. Will try again later`);
  });

/** 停止の理由は、1 行目だけを出す。2 行目以降には、AI の書いた文が入る */
const firstLine = (v: unknown): string => (typeof v === "string" ? v.trim().split(/[\r\n\u2028\u2029]/)[0]! : "");

const STOP_KIND = new Map([
  ["blocked", t("質問があるので止まりました", "Stopped with questions")],
  ["loop_exceeded", t("ループの上限で止まりました", "Stopped at the loop limit")],
  ["failed", t("失敗で止まりました", "Stopped by a failure")],
  ["needs_human", t("人の対応が必要なので止まりました", "Stopped because a human is needed")],
]);

function stopText(m: Meta, { runsRoot = "", readyLabel = "" }: LogEntry): string {
  const reason = firstLine(m.message);
  const head = `${STOP_KIND.get(str(m.kind)) ?? t("止まりました", "Stopped")}${reason ? `: ${reason}` : ""}`;
  const next = m.stopId
    ? replyCommand(runsRoot)
    : t(`停止を記録できなかったため、snpa reply では回答できません。再開するには、issue に ${readyLabel} を付け直してください`, `Could not record the stop, so you cannot reply with snpa reply. To resume, add ${readyLabel} to the issue again`);
  return `${head}\n${next}`;
}

const replyCommand = (runsRoot: string) => t(`回答する: snpa reply ${shellQuote(runsRoot)}`, `To reply: snpa reply ${shellQuote(runsRoot)}`);

const SIGNAL_TEXT = (sig: string) => rule(t(`${sig} を受け取ったので、実行中の run を止めて終了します`, `Received ${sig}, so stopping the running runs and exiting`));
const STOP_SIGNAL = new Map([
  ["closed", t("issue が閉じられた", "The issue was closed")],
  ["needsHuman", t("人の対応を求めるラベルが付けられた", "A label asking for a human was added")],
  ["notRunning", t("実行中のラベルが外された", "The running label was removed")],
]);
const retryScheduled = (what: string) =>
  rule((m) => t(`${what}。${Number(m.wait) / 1_000} 秒後に再試行します（${str(m.retries)} 回目）`, `${what}. Retrying in ${Number(m.wait) / 1_000} seconds (attempt ${str(m.retries)})`));

/** ログの message → 表示する文。error の項目は、文の後に付ける。もともと利用者向けの文のログは、ここに書かない */
const RULES = new Map<string, Rule>([
  ["started; waiting for issues", rule((m) => t(`issue を待っています: ${str(m.repo)}（ラベル ${str(m.label)}）`, `Watching for issues: ${str(m.repo)} (label ${str(m.label)})`), WAITING)],
  ["run started", rule((m) => (m.mode === "resume" ? t("再開しました", "Resumed") : t("開始しました", "Started")), STARTED)],
  ["handling result of finished run", rule(t("前回終わっていた run の結果を処理します", "Processing the result of a run that had finished earlier"))],
  ["run succeeded", rule((m) => (m.pr ? t(`完了しました: ${str(m.pr)}`, `Completed: ${str(m.pr)}`) : t("完了しました（PR の URL を取得できていません）", "Completed (could not get the PR URL)")), SUCCEEDED)],
  ["stopped; waiting for human", rule(stopText, STOPPED)],
  ["drafting answers", rule(t("回答案を作成しています", "Drafting answers"), DRAFTING)],
  ["drafted answers", rule((_, e) => t(`回答案を作成しました\n${replyCommand(e.runsRoot ?? "")}`, `Drafted answers\n${replyCommand(e.runsRoot ?? "")}`), DRAFTED)],
  ["run aborted", rule(t("中止しました", "Aborted"), ENDED)],
  ["issue is closed; run ended", rule(t("issue が閉じられたので、終了しました", "The issue was closed, so the run ended"), ENDED)],
  ["issue is closed; closed stop", rule(t("issue が閉じられたので、停止を閉じて終了しました", "The issue was closed, so the stop was closed and the run ended"), ENDED)],

  ["run failed; retry scheduled", retryScheduled(t("実行に失敗しました", "The run failed"))],
  ["run failed to start; retry scheduled", retryScheduled(t("起動できませんでした", "Could not start"))],
  ["run failed to start", rule(t("sandbox を起動できませんでした", "Could not start the sandbox"))],
  ["reply rejected", rule((m) => t(`回答を受け付けられませんでした: ${str(m.reason)}`, `The reply was rejected: ${str(m.reason)}`))],
  ["recovered runs", rule((m) => t(`前回の run を引き継ぎました: ${Array.isArray(m.runs) ? m.runs.map(str).join("、") : str(m.runs)}`, `Took over the previous runs: ${Array.isArray(m.runs) ? m.runs.map(str).join(", ") : str(m.runs)}`))],
  ["recovered run", rule(t("run を引き継ぎました", "Took over the run"))],
  ["sandbox from a previous orchestrator is still running; stopping it", rule(t("前回起動した sandbox が残っているので、止めます", "A sandbox started earlier is still running, so stopping it"))],
  ["continued recording stop", rule(t("途中だった停止の記録を続けました", "Continued recording a stop that was interrupted"))],
  ["cleaned up run of closed issue", rule(t("閉じた issue の run を後始末しました", "Cleaned up the run of a closed issue"))],
  ["deleted run files of closed issue", rule(t("閉じた issue の run のファイルを消しました", "Deleted the run files of a closed issue"))],
  ["stopping run by human request", rule((m) => t(`${STOP_SIGNAL.get(str(m.signal)) ?? "人の操作があった"}ので、実行を止めます`, `${STOP_SIGNAL.get(str(m.signal)) ?? "There was a human action"}, so stopping the run`))],
  ["received SIGINT; stopping children", SIGNAL_TEXT("SIGINT")],
  ["received SIGTERM; stopping children", SIGNAL_TEXT("SIGTERM")],
  ["received SIGHUP; stopping children", SIGNAL_TEXT("SIGHUP")],
  ["failed to report state to herdr", rule(t("herdr に状態を伝えられません", "Cannot report the state to herdr"))],
  ["failed to summarize runs for herdr", rule(t("herdr に伝える状態を調べられません", "Cannot determine the state to report to herdr"))],

  ["state is unreadable; not recovering", rule(t("状態ファイルを読めないので、引き継ぎません", "Cannot read the state file, so not taking over the run"))],
  ["state is unreadable", rule(t("状態ファイルを読めません", "Cannot read the state file"))],
  ["status is unreadable", rule(t("実行の結果を確かめられません", "Cannot determine the result of the run"))],
  ["failed to record stop", rule((m) => {
    const reason = firstLine(m.message);
    return t(`停止を記録できませんでした${reason ? `（理由: ${reason}）` : ""}`, `Could not record the stop${reason ? ` (reason: ${reason})` : ""}`);
  })],
  ["failed to close older stops", rule(t("古い停止を閉じられませんでした", "Could not close older stops"))],
  ["failed to draft answers", rule(t("回答案を作れませんでした", "Could not draft answers"))],
  ["failed to clean up workspace of rejected reply", rule(t("受け付けなかった回答の後始末ができませんでした", "Could not clean up after the rejected reply"))],
  ["failed to comment", rule((m) => (m.issueId === undefined ? t("issue にコメントできませんでした", "Could not comment on the issue") : t(`issue #${str(m.issueId)} にコメントできませんでした`, `Could not comment on issue #${str(m.issueId)}`)))],
  ["failed to write event", rule(t("出来事を記録できませんでした", "Could not record the event"))],
  ["failed to discard some leftovers", rule(t("前の実行の書きかけの一部を消せませんでした", "Could not delete some leftovers of the previous attempt"))],
  ["discarded leftovers may remain in git", rule((m) => t(`捨てた書きかけの内容が git の中に残っていることがあります。${str(m.workdir)} で git gc --prune=now を実行してください`, `Discarded leftovers may remain inside git. Run git gc --prune=now in ${str(m.workdir)}`))],
  ["failed to update state", rule(t("状態ファイルを更新できませんでした", "Could not update the state file"))],

  ["dependency still open; skipping", repeated((m) => t(`依存の #${str(m.dependency)} がまだ閉じていないので、待っています`, `Waiting because dependency #${str(m.dependency)} is still open`))],
  ["tick failed", repeated(t("issue の確認に失敗しました", "Failed to check issues"))],
  ["cannot tell whether a previous sandbox is still running; not starting", repeated(t("前回の sandbox が動いているかを確かめられないので、起動しません", "Cannot tell whether the previous sandbox is still running, so not starting"))],
  ["cannot confirm whether reply is reflected", repeated(t("回答が反映されたかを確かめられません", "Cannot confirm whether the reply is reflected"))],
  ["failed to recover run; will try again", retried(t("run を引き継げません", "Cannot take over the run"))],
  ["failed to check recovered stop; will try again", retried(t("引き継いだ停止を確認できません", "Cannot check the recovered stop"))],
  ["failed to clean up run; will try again", retried(t("run を後始末できません", "Cannot clean up the run"))],
  ["failed to delete leftover run files; will try again", retried(t("消し残した run のファイルを削除できません", "Cannot delete the leftover run files"))],
  ["failed to delete run files; will try again", retried(t("run のファイルを削除できません", "Cannot delete the run files"))],
  ["failed to get issue; will try again", retried(t("issue を取得できません", "Cannot get the issue"))],
  ["failed to get dependency; will try again", retried((m) => t(`依存の #${str(m.dependency)} を取得できません`, `Cannot get dependency #${str(m.dependency)}`))],
  ["failed to prepare workspace; will try again", retried(t("ワークスペースを準備できません", "Cannot prepare the workspace"))],
  ["failed to check issue body; will try again", retried(t("issue の本文を確認できません", "Cannot check the issue body"))],
  ["failed to get rendered issue body; will try again", retried(t("issue の本文の表示結果を取得できません", "Cannot get the rendered issue body"))],
  ["issue body differs from the checked one; will try again", retried(t("issue の本文が、点検した後に変わっています", "The issue body changed after it was checked"))],
  ["failed to handle exit; will try again", retried(t("終了した run の処理に失敗しました", "Failed to process the finished run"))],
  ["failed to list running issues; will try again", retried(t("実行中の issue の一覧を取得できません", "Cannot get the list of running issues"))],
  ["failed to get running issue; will try again", retried(t("実行中の issue を取得できません", "Cannot get the running issue"))],
  ["retry could not be processed; will try again", retried(t("再試行を処理できません", "Cannot process the retry"))],
  ["failed to process replies; will try again", retried(t("回答を処理できません", "Cannot process the replies"))],
  ["failed to check reflected replies; will try again", retried(t("回答が反映されたかを確認できません", "Cannot check whether the reply is reflected"))],
  ["failed to apply reply; will try again", retried(t("回答を反映できません", "Cannot reflect the reply"))],
  ["failed to record closed stop; will try again", retried(t("解決した停止を記録できません", "Cannot record the resolved stop"))],
  ["failed to update labels; will try again", retried(t("ラベルを更新できません", "Cannot update the labels"))],
  ["failed to mark pull request ready for review; will try again", retried((m) => t(`PR #${str(m.pr)} の Draft を外せません`, `Cannot take PR #${str(m.pr)} out of draft`))],
  ["failed to comment; will try again", retried(t("issue にコメントできません", "Cannot comment on the issue"))],
  ["failed to check issue of unreadable state; will try again", retried(t("状態ファイルを読めない run の issue を確認できません", "Cannot check the issue of the run whose state file is unreadable"))],
]);

/**
 * message が、そのまま見せる利用者向けの文か。t() で書くログは、日本語なら仮名や漢字を含み、英語なら大文字で始める。
 * 対応する文を RULES に持つ英語のログは、小文字で始まる
 */
// i18n-ignore: 日本語の文を見分けるための文字の範囲
const SENTENCE = /^[A-Z]|[ぁ-んァ-ヶ一-龠]/;

/** ログの文（run の名前は除く） */
function describe(entry: LogEntry, rule: Rule | undefined): string {
  const { message, meta = {} } = entry;
  const withError = (text: string) => (meta.error === undefined ? text : `${text}: ${str(meta.error)}`);
  if (rule) return withError(rule.text(meta, entry));
  if (SENTENCE.test(message)) return withError(message);
  // 対応する文の無いログは、捨てずにそのまま出す。run の名前にした項目は繰り返さない
  const named = meta.runId !== undefined ? "runId" : "issue";
  const rest = Object.entries(meta).flatMap(([k, v]) => (k === named || k === "project" || v === undefined ? [] : [`${k}=${str(v)}`]));
  return [message, ...rest].join(" ");
}

/** 行の先頭に付ける名前。--all では `<プロジェクト>/<run>` */
function nameOf({ project, meta = {} }: LogEntry): string {
  const run = meta.runId !== undefined ? str(meta.runId) : meta.issue !== undefined ? `issue-${str(meta.issue)}` : undefined;
  return [project ?? meta.project, run].filter((v) => v !== undefined).map(str).join("/");
}

const dateTime = (d: Date) => `${d.getMonth() + 1}/${d.getDate()} ${clockTime(d)}`;

/** ログを順に渡すと、表示する文を返す。繰り返しとして省くなら null */
export function createLogView({ color }: { color: boolean }): (entry: LogEntry, now: Date) => string | null {
  /** 繰り返しうるログ → 最後に出した時刻 */
  const shown = new Map<string, number>();
  return (entry, now) => {
    const rule = RULES.get(entry.message);
    if (rule?.repeat) {
      const at = now.getTime();
      for (const [key, last] of shown) if (at - last >= REPEAT_MS) shown.delete(key);
      const key = JSON.stringify([entry.level, entry.message, entry.project, entry.meta]);
      if (shown.has(key)) return null;
      shown.set(key, at);
    }
    const [symbol, code] = rule?.style ?? BY_LEVEL[entry.level];
    const name = nameOf(entry);
    const text = describe(entry, rule);
    // タブは桁がずれるので、空白にする
    const body = plainText(eventText(dateTime(now), symbol, name ? `${name}  ${text}` : text)).replaceAll("\t", " ");
    return color ? colorLines(body, code) : body;
  };
}
