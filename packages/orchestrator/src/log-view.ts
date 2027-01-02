import { EVENT_COLOR, clockTime, colorLines, eventText, plainText, shellQuote } from "@snpa/common";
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
  repeated((m, e) => `${typeof what === "string" ? what : what(m, e)}。あとでやり直します`);

/** 停止の理由は、1 行目だけを出す。2 行目以降には、AI の書いた文が入る */
const firstLine = (v: unknown): string => (typeof v === "string" ? v.trim().split(/[\r\n\u2028\u2029]/)[0]! : "");

const STOP_KIND = new Map([
  ["blocked", "質問があるので"],
  ["loop_exceeded", "ループの上限で"],
  ["failed", "失敗で"],
  ["needs_human", "人の対応が必要なので"],
]);

function stopText(m: Meta, { runsRoot = "", readyLabel = "" }: LogEntry): string {
  const reason = firstLine(m.message);
  const head = `${STOP_KIND.get(str(m.kind)) ?? ""}止まりました${reason ? `: ${reason}` : ""}`;
  const next = m.stopId
    ? replyCommand(runsRoot)
    : `停止を記録できなかったため、snpa reply では回答できません。再開するには、issue に ${readyLabel} を付け直してください`;
  return `${head}\n${next}`;
}

const replyCommand = (runsRoot: string) => `回答する: snpa reply ${shellQuote(runsRoot)}`;

const SIGNAL_TEXT = (sig: string) => rule(`${sig} を受け取ったので、実行中の run を止めて終了します`);
const STOP_SIGNAL = new Map([
  ["closed", "issue が閉じられた"],
  ["needsHuman", "人の対応を求めるラベルが付けられた"],
  ["notRunning", "実行中のラベルが外された"],
]);
const retryScheduled = (what: string) =>
  rule((m) => `${what}。${Number(m.wait) / 1_000} 秒後に再試行します（${str(m.retries)} 回目）`);

/** ログの message → 表示する文。error の項目は、文の後に付ける。もともと日本語のログは、ここに書かない */
const RULES = new Map<string, Rule>([
  ["started; waiting for issues", rule((m) => `issue を待っています: ${str(m.repo)}（ラベル ${str(m.label)}）`, WAITING)],
  ["run started", rule((m) => (m.mode === "resume" ? "再開しました" : "開始しました"), STARTED)],
  ["handling result of finished run", rule("前回終わっていた run の結果を処理します")],
  ["run succeeded", rule((m) => (m.pr ? `完了しました: ${str(m.pr)}` : "完了しました（PR の URL を取得できていません）"), SUCCEEDED)],
  ["stopped; waiting for human", rule(stopText, STOPPED)],
  ["drafting answers", rule("回答案を作成しています", DRAFTING)],
  ["drafted answers", rule((_, e) => `回答案を作成しました\n${replyCommand(e.runsRoot ?? "")}`, DRAFTED)],
  ["run aborted", rule("中止しました", ENDED)],
  ["issue is closed; run ended", rule("issue が閉じられたので、終了しました", ENDED)],
  ["issue is closed; closed stop", rule("issue が閉じられたので、停止を閉じて終了しました", ENDED)],

  ["run failed; retry scheduled", retryScheduled("実行に失敗しました")],
  ["run failed to start; retry scheduled", retryScheduled("起動できませんでした")],
  ["run failed to start", rule("sandbox を起動できませんでした")],
  ["reply rejected", rule((m) => `回答を受け付けられませんでした: ${str(m.reason)}`)],
  ["recovered runs", rule((m) => `前回の run を引き継ぎました: ${Array.isArray(m.runs) ? m.runs.map(str).join("、") : str(m.runs)}`)],
  ["recovered run", rule("run を引き継ぎました")],
  ["sandbox from a previous orchestrator is still running; stopping it", rule("前回起動した sandbox が残っているので、止めます")],
  ["continued recording stop", rule("途中だった停止の記録を続けました")],
  ["cleaned up run of closed issue", rule("閉じた issue の run を後始末しました")],
  ["deleted run files of closed issue", rule("閉じた issue の run のファイルを消しました")],
  ["stopping run by human request", rule((m) => `${STOP_SIGNAL.get(str(m.signal)) ?? "人の操作があった"}ので、実行を止めます`)],
  ["received SIGINT; stopping children", SIGNAL_TEXT("SIGINT")],
  ["received SIGTERM; stopping children", SIGNAL_TEXT("SIGTERM")],
  ["received SIGHUP; stopping children", SIGNAL_TEXT("SIGHUP")],
  ["failed to report state to herdr", rule("herdr に状態を伝えられません")],
  ["failed to summarize runs for herdr", rule("herdr に伝える状態を調べられません")],

  ["state is unreadable; not recovering", rule("状態ファイルを読めないので、引き継ぎません")],
  ["state is unreadable", rule("状態ファイルを読めません")],
  ["status is unreadable", rule("実行の結果を確かめられません")],
  ["failed to record stop", rule((m) => {
    const reason = firstLine(m.message);
    return `停止を記録できませんでした${reason ? `（理由: ${reason}）` : ""}`;
  })],
  ["failed to close older stops", rule("古い停止を閉じられませんでした")],
  ["failed to draft answers", rule("回答案を作れませんでした")],
  ["failed to clean up workspace of rejected reply", rule("受け付けなかった回答の後始末ができませんでした")],
  ["failed to comment", rule((m) => (m.issueId === undefined ? "issue にコメントできませんでした" : `issue #${str(m.issueId)} にコメントできませんでした`))],
  ["failed to write event", rule("出来事を記録できませんでした")],
  ["failed to discard some leftovers", rule("前の実行の書きかけの一部を消せませんでした")],
  ["discarded leftovers may remain in git", rule((m) => `捨てた書きかけの内容が git の中に残っていることがあります。${str(m.workdir)} で git gc --prune=now を実行してください`)],
  ["failed to update state", rule("状態ファイルを更新できませんでした")],

  ["dependency still open; skipping", repeated((m) => `依存の #${str(m.dependency)} がまだ閉じていないので、待っています`)],
  ["tick failed", repeated("issue の確認に失敗しました")],
  ["cannot tell whether a previous sandbox is still running; not starting", repeated("前回の sandbox が動いているかを確かめられないので、起動しません")],
  ["cannot confirm whether reply is reflected", repeated("回答が反映されたかを確かめられません")],
  ["failed to recover run; will try again", retried("run を引き継げません")],
  ["failed to check recovered stop; will try again", retried("引き継いだ停止を確認できません")],
  ["failed to clean up run; will try again", retried("run を後始末できません")],
  ["failed to delete leftover run files; will try again", retried("消し残した run のファイルを削除できません")],
  ["failed to delete run files; will try again", retried("run のファイルを削除できません")],
  ["failed to get issue; will try again", retried("issue を取得できません")],
  ["failed to get dependency; will try again", retried((m) => `依存の #${str(m.dependency)} を取得できません`)],
  ["failed to prepare workspace; will try again", retried("ワークスペースを準備できません")],
  ["failed to check issue body; will try again", retried("issue の本文を確認できません")],
  ["failed to get rendered issue body; will try again", retried("issue の本文の表示結果を取得できません")],
  ["issue body differs from the checked one; will try again", retried("issue の本文が、点検した後に変わっています")],
  ["failed to handle exit; will try again", retried("終了した run の処理に失敗しました")],
  ["failed to list running issues; will try again", retried("実行中の issue の一覧を取得できません")],
  ["failed to get running issue; will try again", retried("実行中の issue を取得できません")],
  ["retry could not be processed; will try again", retried("再試行を処理できません")],
  ["failed to process replies; will try again", retried("回答を処理できません")],
  ["failed to check reflected replies; will try again", retried("回答が反映されたかを確認できません")],
  ["failed to apply reply; will try again", retried("回答を反映できません")],
  ["failed to record closed stop; will try again", retried("解決した停止を記録できません")],
  ["failed to update labels; will try again", retried("ラベルを更新できません")],
  ["failed to mark pull request ready for review; will try again", retried((m) => `PR #${str(m.pr)} の Draft を外せません`)],
  ["failed to comment; will try again", retried("issue にコメントできません")],
  ["failed to check issue of unreadable state; will try again", retried("状態ファイルを読めない run の issue を確認できません")],
]);

const JAPANESE = /[ぁ-んァ-ヶ一-龠]/;

/** ログの文（run の名前は除く） */
function describe(entry: LogEntry, rule: Rule | undefined): string {
  const { message, meta = {} } = entry;
  const withError = (text: string) => (meta.error === undefined ? text : `${text}: ${str(meta.error)}`);
  if (rule) return withError(rule.text(meta, entry));
  if (JAPANESE.test(message)) return withError(message);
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
