import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assertEnglish } from "./i18n-helpers.js";

/* 英語のときの `snpa start` の端末向けの表示。元のログをそのまま出さず、日本語と同じ内容の英語の文にする */

// 言語は読み込みの時点で決まるので、設定してから読み込む
process.env.SNPA_LANG = "en";
const { createLogView } = await import("../src/log-view.js");

type Level = "info" | "warn" | "error";
type Meta = Record<string, unknown>;
const NOW = new Date(2026, 11, 30, 14, 3, 22);
const entry = (level: Level, message: string, meta?: Meta, over: Record<string, unknown> = {}) =>
  ({ level, message, meta, runsRoot: "/path/to/runs", readyLabel: "ai:ready", ...over });
const line = (message: string, meta?: Meta, level: Level = "info"): string => {
  const text = createLogView({ color: false })(entry(level, message, meta), NOW);
  assert.equal(typeof text, "string", `省かれた: ${message}`);
  return text!;
};
/** 日時、記号、run の名前を除いた文 */
const said = (text: string) => text.replace(/^\S+ \S+ +(\P{L}+ )?(issue-\d+ {2})?/u, "");

/** 英語の文になっていて、元のログや項目の羅列ではない */
function assertTranslated(message: string, meta: Meta = {}, ...values: string[]) {
  const text = line(message, { runId: "issue-12", ...meta });
  assertEnglish(text);
  assert.notEqual(said(text), message, "元のログのまま");
  assert.doesNotMatch(text, /\b(runId|mode|reason|error|wait|retries|signal|workdir|issueId|dependency|stopId|kind|repo|label|runsRoot|pr|runs|issue)=/, "項目の羅列");
  for (const value of values) assert.ok(text.includes(value), `${value} がありません: ${text}`);
  return text;
}

const SIMPLE = [
  "handling result of finished run", "drafting answers", "run aborted", "issue is closed; run ended", "issue is closed; closed stop",
  "run failed to start", "recovered run", "sandbox from a previous orchestrator is still running; stopping it", "continued recording stop",
  "cleaned up run of closed issue", "deleted run files of closed issue", "failed to report state to herdr", "failed to summarize runs for herdr",
  "state is unreadable; not recovering", "state is unreadable", "status is unreadable", "failed to record stop", "failed to close older stops",
  "failed to draft answers", "failed to clean up workspace of rejected reply", "failed to comment", "failed to write event",
  "failed to discard some leftovers", "failed to update state", "tick failed", "cannot tell whether a previous sandbox is still running; not starting",
  "cannot confirm whether reply is reflected",
];
const RETRIED = [
  "failed to recover run", "failed to check recovered stop", "failed to clean up run", "failed to delete leftover run files",
  "failed to delete run files", "failed to get issue", "failed to prepare workspace", "failed to check issue body", "failed to get rendered issue body",
  "issue body differs from the checked one", "failed to handle exit", "failed to list running issues", "failed to get running issue",
  "retry could not be processed", "failed to process replies", "failed to check reflected replies", "failed to apply reply",
  "failed to record closed stop", "failed to update labels", "failed to comment", "failed to check issue of unreadable state",
].map((m) => `${m}; will try again`);

describe("英語のときの端末向けの表示", () => {
  it("項目の無いログは、英語の文にする", () => {
    for (const message of SIMPLE) assertTranslated(message);
  });

  it("あとでやり直すログは、やり直すことを英語で伝え、error も付ける", () => {
    for (const message of RETRIED) {
      const text = assertTranslated(message, { error: "boom" }, "boom");
      assert.match(said(text).split("\n")[0]!, /retry|again|later/i, message);
    }
  });

  it("ログの項目の値を、英語の文に入れる", () => {
    const repo = assertTranslated("started; waiting for issues", { repo: "o/name", label: "ai:ready" }, "o/name", "ai:ready");
    assert.match(repo, /👂/);
    assert.notEqual(said(line("run started", { mode: "new" })), said(line("run started", { mode: "resume" })));
    assertTranslated("run started", { mode: "new" });
    assertTranslated("run succeeded", { pr: "https://example.test/pull/1" }, "https://example.test/pull/1");
    assertTranslated("run succeeded", { pr: null });
    for (const message of ["run failed; retry scheduled", "run failed to start; retry scheduled"]) assertTranslated(message, { wait: 60_000, retries: 2 }, "60", "2");
    assertTranslated("reply rejected", { reason: "some reason" }, "some reason");
    assertTranslated("recovered runs", { runs: ["issue-1", "issue-2"] }, "issue-1", "issue-2");
    assertTranslated("dependency still open; skipping", { dependency: 7 }, "#7");
    assertTranslated("failed to get dependency; will try again", { dependency: 7 }, "#7");
    assertTranslated("failed to mark pull request ready for review; will try again", { pr: 41 }, "#41");
    assertTranslated("failed to comment", { issueId: "33" }, "#33");
    assertTranslated("discarded leftovers may remain in git", { workdir: "/w/dir" }, "/w/dir", "git gc --prune=now");
    assertTranslated("failed to record stop", { message: "the reason\nAI text" }, "the reason");
    for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) assertTranslated(`received ${sig}; stopping children`, {}, sig);
    const signals = ["closed", "needsHuman", "notRunning"].map((signal) => said(assertTranslated("stopping run by human request", { signal })));
    assert.equal(new Set(signals).size, 3, signals.join("\n"));
    assertTranslated("drafted answers", {}, "snpa reply /path/to/runs");
  });

  it("停止は、種類ごとの文と、理由の 1 行目と、次にすることを出す", () => {
    const meta = { kind: "blocked", stopId: "001", message: "the reason\nAI text" };
    const texts = ["blocked", "loop_exceeded", "failed", "needs_human"].map((kind) => {
      const text = assertTranslated("stopped; waiting for human", { ...meta, kind }, "the reason", "snpa reply /path/to/runs");
      assert.doesNotMatch(text, /AI text/);
      return said(text);
    });
    assert.equal(new Set(texts).size, 4, texts.join("\n"));
    const unrecorded = assertTranslated("stopped; waiting for human", { ...meta, stopId: undefined }, "ai:ready", "snpa reply");
    assert.doesNotMatch(unrecorded, /snpa reply \/path/);
  });

  it("同じログの繰り返しは省き、対応する文の無い英語のログは、そのまま出す", () => {
    const view = createLogView({ color: false });
    const e = entry("error", "tick failed", { error: "x" });
    assert.notEqual(view(e, NOW), null);
    assert.equal(view(e, NOW), null);
    assert.match(line("something unknown", { foo: 1 }), /something unknown foo=1/);
  });
});
