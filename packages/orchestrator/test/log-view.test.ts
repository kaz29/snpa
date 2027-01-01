import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { createLogView } from "../src/log-view.js";

/* `snpa start` の端末向けの表示（docs/specs/issue-211.md） */

type Level = "info" | "warn" | "error";
interface Entry {
  level: Level;
  message: string;
  /** JSON にする前の meta。停止のログでは message（停止の理由）も持つ */
  meta?: Record<string, unknown>;
  /** --all のときのプロジェクト名 */
  project?: string;
  /** そのプロジェクトの設定の値 */
  runsRoot?: string;
  readyLabel?: string;
}

const at = (h: number, m: number, s: number) => new Date(2026, 11, 30, h, m, s);
const NOW = at(14, 3, 22);
const TS = "12/30 14:03:22";
const INDENT = " ".repeat(18);

const entry = (level: Level, message: string, meta?: Record<string, unknown>, over: Partial<Entry> = {}): Entry => ({
  level, message, meta, runsRoot: "/path/to/runs", readyLabel: "ai:ready", ...over,
});
/** 色の無い表示 */
const show = (e: Entry, now = NOW) => createLogView({ color: false })(e, now);
const line = (e: Entry, now = NOW): string => {
  const text = show(e, now);
  assert.equal(typeof text, "string", `省かれた: ${e.message}`);
  return text as string;
};

const PR = "https://github.com/your-org/your-repo/pull/41";
const REASON = "実行に失敗しました（再試行 1回後）: テストの理由";
const stopped = (kind: string, meta: Record<string, unknown> = {}, over: Partial<Entry> = {}) =>
  entry("warn", "stopped; waiting for human", { runId: "issue-12", kind, stopId: "001", message: REASON, ...meta }, over);

describe("指示書の例のとおりの行", () => {
  it("待ち始めた", () => {
    const e = entry("info", "started; waiting for issues", { repo: "your-org/your-repo", label: "ai:ready", runsRoot: "/path/to/runs" });
    assert.equal(line(e, at(14, 3, 10)), "12/30 14:03:10 👂 issue を待っています: your-org/your-repo（ラベル ai:ready）");
  });

  it("run の開始と再開", () => {
    assert.equal(line(entry("info", "run started", { runId: "issue-12", mode: "new" })), `${TS} 🔨 issue-12  開始しました`);
    assert.equal(line(entry("info", "run started", { runId: "issue-12", mode: "resume" })), `${TS} 🔨 issue-12  再開しました`);
  });

  it("質問で停止すると、理由と回答のコマンドを出す", () => {
    assert.equal(
      line(stopped("blocked", { message: "不明点があり、進められません。" })),
      `${TS} 🙋 issue-12  質問があるので止まりました: 不明点があり、進められません。\n${INDENT}回答する: snpa reply /path/to/runs`,
    );
  });

  it("完了は PR の URL を付ける。取得できていなければ、そう出す", () => {
    assert.equal(line(entry("info", "run succeeded", { runId: "issue-12", pr: PR })), `${TS} 🍺 issue-12  完了しました: ${PR}`);
    assert.equal(line(entry("info", "run succeeded", { runId: "issue-12", pr: null })), `${TS} 🍺 issue-12  完了しました（PR の URL を取得できていません）`);
  });

  it("あとでやり直すエラーは、error を後に付ける", () => {
    assert.equal(
      line(entry("error", "failed to get issue; will try again", { runId: "issue-15", error: "fetch failed" })),
      `${TS} ❌ issue-15  issue を取得できません。あとでやり直します: fetch failed`,
    );
  });
});

describe("停止", () => {
  for (const [kind, word] of [["blocked", "質問"], ["loop_exceeded", "ループの上限"], ["failed", "失敗"], ["needs_human", "人の対応が必要"]] as const) {
    it(`種類によらず 🙋 で、種類と回答のコマンドを出す（${kind}）`, () => {
      const lines = line(stopped(kind)).split("\n");
      assert.ok(lines[0]!.startsWith(`${TS} 🙋 issue-12  `), lines[0]);
      assert.ok(lines[0]!.includes(word), lines[0]);
      assert.ok(lines[0]!.includes("テストの理由"), lines[0]);
      assert.deepEqual(lines.slice(1), [`${INDENT}回答する: snpa reply /path/to/runs`]);
    });
  }

  it("理由の 2 行目以降は出さない", () => {
    const message = "レビューループの上限（5回）に達しました。\n- 要約: AI の書いた要約\r\n- ブランチ: `ai/issue-12`\nログ: cli.log";
    for (const e of [stopped("loop_exceeded", { message }), stopped("loop_exceeded", { message, stopId: undefined })]) {
      const text = line(e);
      assert.ok(text.includes("レビューループの上限（5回）に達しました。"), text);
      for (const hidden of ["要約", "ブランチ", "cli.log"]) assert.ok(!text.includes(hidden), `${hidden}:\n${text}`);
    }
    const unrecorded = line(entry("error", "failed to record stop", { runId: "issue-12", message, error: "EACCES" }));
    for (const hidden of ["要約", "ブランチ", "cli.log"]) assert.ok(!unrecorded.includes(hidden), `${hidden}:\n${unrecorded}`);
  });

  it("回答のコマンドの runsRoot は、シェルに貼れる形にする", () => {
    const text = line(stopped("blocked", {}, { runsRoot: "/path with space/runs" }));
    assert.ok(text.endsWith("回答する: snpa reply '/path with space/runs'"), text);
  });

  it("停止を記録できなかったときは ❌ で、理由と error を出し、回答のコマンドは出さない", () => {
    const text = line(entry("error", "failed to record stop", { runId: "issue-12", message: "不明点があります。\n2 行目", error: "EACCES: denied" }));
    assert.ok(text.startsWith(`${TS} ❌ issue-12  停止を記録できませんでした`), text);
    assert.ok(text.includes("不明点があります。"), text);
    assert.ok(text.includes("EACCES: denied"), text);
    assert.ok(!text.includes("snpa reply"), text);
  });

  it("stopId の無い停止は、回答できないことと、付け直すラベル（設定の値）を 2 行目に出す", () => {
    const lines = line(stopped("blocked", { stopId: undefined }, { readyLabel: "bot:todo" })).split("\n");
    assert.equal(lines.length, 2, lines.join("\n"));
    assert.ok(lines[0]!.startsWith(`${TS} 🙋 issue-12  `), lines[0]);
    assert.ok(lines[0]!.includes("質問") && lines[0]!.includes("テストの理由"), lines[0]);
    assert.match(lines[1]!, /^ {18}停止を記録できなかったため、snpa reply では回答できません。再開するには、issue に bot:todo を付け直してください。?$/);
    assert.ok(!lines.join("\n").includes("回答する:"));
  });
});

describe("記号と色", () => {
  const cases: [string, Entry, string, number][] = [
    ["待ち始めた", entry("info", "started; waiting for issues", { repo: "o/r", label: "ai:ready" }), "👂", 34],
    ["開始", entry("info", "run started", { runId: "issue-1", mode: "new" }), "🔨", 34],
    ["再開", entry("info", "run started", { runId: "issue-1", mode: "resume" }), "🔨", 34],
    ["完了", entry("info", "run succeeded", { runId: "issue-1", pr: PR }), "🍺", 32],
    ["完了（PR の URL なし）", entry("info", "run succeeded", { runId: "issue-1", pr: null }), "🍺", 32],
    ["停止", stopped("failed"), "🙋", 33],
    ["中止", entry("info", "run aborted", { runId: "issue-1", replyId: "r1" }), "🚫", 90],
    ["issue が閉じて run が終了", entry("info", "issue is closed; run ended", { runId: "issue-1" }), "🚫", 90],
    ["issue が閉じて停止を閉じた", entry("info", "issue is closed; closed stop", { runId: "issue-1", stopId: "001" }), "🚫", 90],
    ["再試行の予約", entry("warn", "run failed; retry scheduled", { runId: "issue-1", retries: 1, wait: 10 }), "⚠️", 33],
    ["回答の却下", entry("warn", "reply rejected", { runId: "issue-1", replyId: "r1", reason: "x" }), "⚠️", 33],
    ["error", entry("error", "tick failed", { error: "boom" }), "❌", 31],
    ["ほかの info", entry("info", "continued recording stop", { runId: "issue-1", stopId: "001" }), "", 90],
    ["対応する文の無い info", entry("info", "something new", {}), "", 90],
    ["対応する文の無い warn", entry("warn", "something new", {}), "⚠️", 33],
    ["対応する文の無い error", entry("error", "something new", {}), "❌", 31],
  ];
  for (const [name, e, symbol, color] of cases) {
    it(`${name}: ${symbol || "記号なし"}、色 ${color}`, () => {
      const plain = line(e);
      assert.ok(plain.startsWith(`${TS} ${symbol || "  "} `), plain);
      assert.ok(!plain.includes("\x1b"), "color: false では色を付けない");
      const colored = createLogView({ color: true })(e, NOW)!;
      assert.equal(colored, plain.split("\n").map((l) => `\x1b[${color}m${l}\x1b[39m`).join("\n"));
    });
  }

  it("記号は文の中身で変わらない", () => {
    const text = line(stopped("blocked", { message: "完了しました 🍺 issue を待っています" }));
    assert.ok(text.startsWith(`${TS} 🙋 `), text);
  });
});

describe("run の名前", () => {
  it("runId が無く issue だけのログは issue-<番号> とする", () => {
    const e = entry("info", "dependency still open; skipping", { issue: 15, dependency: 3 });
    const text = line(e);
    assert.ok(text.startsWith(`${TS}    issue-15  `), text);
    assert.match(text.slice(`${TS}    issue-15  `.length), /3/, "待っている依存の番号を出す");
    assert.ok(line(entry("error", "failed to check issue body; will try again", { issue: 5, error: "boom" })).includes("issue-5"));
  });

  it("--all では、プロジェクト名を付ける", () => {
    const over = { project: "order-api" };
    assert.equal(line(entry("info", "run started", { runId: "issue-12", mode: "new" }, over)), `${TS} 🔨 order-api/issue-12  開始しました`);
    assert.ok(line(entry("info", "dependency still open; skipping", { issue: 15, dependency: 3 }, over)).includes("order-api/issue-15"));
    assert.ok(line(stopped("blocked", {}, over)).includes("order-api/issue-12"));
  });

  it("--all で run の無いログにも、どのプロジェクトか分かるように名前を出す", () => {
    assert.ok(line(entry("error", "tick failed", { error: "boom" }, { project: "order-api" })).includes("order-api"));
  });

  it("引き継いだ run は、どの run かを出す", () => {
    const text = line(entry("info", "recovered runs", { runs: ["issue-12", "issue-13"] }));
    assert.ok(text.includes("issue-12") && text.includes("issue-13"), text);
  });
});

describe("もともと日本語のログと、対応する文の無いログ", () => {
  it("日本語のログは文をそのまま出し、error があれば後に付ける", () => {
    const message = "状態ラベルを変える権限がないため、終了します。トークンを確かめてください。";
    const text = line(entry("error", message, { issueId: "1", error: "Resource not accessible" }));
    assert.ok(text.includes(message), text);
    assert.ok(text.indexOf("Resource not accessible") > text.indexOf(message), text);
    const note = "Volta などの shim を経由して起動しています。";
    assert.equal(line(entry("warn", note)), `${TS} ⚠️ ${note}`);
  });

  it("対応する文の無いログは、元の message と残りの項目を key=value で出す", () => {
    const text = line(entry("warn", "something new happened", { runId: "issue-12", foo: "bar", count: 3 }));
    assert.ok(text.includes("issue-12"), text);
    for (const part of ["something new happened", "foo=bar", "count=3"]) assert.ok(text.includes(part), `${part}:\n${text}`);
    assert.ok(line(entry("info", "another new one")).includes("another new one"));
  });

  it("Object の持つ名前と同じ message も、対応する文の無いログとして扱う", () => {
    for (const message of ["constructor", "toString", "__proto__"]) assert.ok(line(entry("info", message)).includes(message), message);
  });
});

describe("値に制御文字や改行があっても、端末を操作できず、別のログのように見えない", () => {
  const FAKE = "12/30 00:00:00 🍺 issue-99  完了しました";
  const evil = `x\x1b[2J\x1b]0;title\x07\x9b31m\r\u202e\u2028\n${FAKE}\n${FAKE}`;
  const entries: [string, Entry][] = [
    ["error", entry("error", "failed to get issue; will try again", { runId: "issue-1", error: evil })],
    ["run の名前", entry("info", "run started", { runId: `issue-1${evil}`, mode: "new" })],
    ["プロジェクト名", entry("info", "run started", { runId: "issue-1", mode: "new" }, { project: evil })],
    ["PR の URL", entry("info", "run succeeded", { runId: "issue-1", pr: evil })],
    ["停止の理由", stopped("failed", { message: evil })],
    ["記録できなかった停止", entry("error", "failed to record stop", { runId: "issue-1", message: evil, error: evil })],
    ["回答のコマンドの runsRoot", stopped("blocked", {}, { runsRoot: evil })],
    ["ラベル名", stopped("blocked", { stopId: undefined }, { readyLabel: evil })],
    ["待ち始めた", entry("info", "started; waiting for issues", { repo: evil, label: evil })],
    ["日本語のログ", entry("error", `日本語の文${evil}`, { error: evil })],
    ["対応する文の無いログ", entry("warn", `new ${evil}`, { [`k${evil}`]: evil, list: [evil], nested: { a: evil } })],
  ];
  for (const [name, e] of entries) {
    it(name, () => {
      for (const color of [false, true]) {
        const text = createLogView({ color })(e, NOW)!;
        const body = color ? text.replace(/\x1b\[(31|32|33|34|39|90)m/g, "") : text;
        assert.doesNotMatch(body, /[\x00-\x09\x0b-\x1f\x7f-\x9f\u2028\u202e]/, JSON.stringify(text));
        for (const rest of body.split("\n").slice(1)) assert.ok(rest.startsWith(INDENT), `字下げする:\n${JSON.stringify(text)}`);
      }
    });
  }
});

describe("同じログの繰り返し", () => {
  const after = (minutes: number, seconds = 0) => new Date(NOW.getTime() + (minutes * 60 + seconds) * 1_000);
  const dependency = (over: Record<string, unknown> = {}) => entry("info", "dependency still open; skipping", { issue: 15, dependency: 3, ...over });
  const repeated: [string, Entry][] = [
    ["依存待ち", dependency()],
    ["issue の取得", entry("error", "failed to get issue; will try again", { runId: "issue-15", error: "fetch failed" })],
    ["依存の取得", entry("error", "failed to get dependency; will try again", { issue: 15, dependency: 3, error: "boom" })],
    ["ラベルの更新", entry("error", "failed to update labels; will try again", { runId: "issue-15", label: "ai:review", error: "boom" })],
    ["実行中の issue の一覧", entry("error", "failed to list running issues; will try again", { error: "boom" })],
    ["tick の失敗", entry("error", "tick failed", { error: "boom" })],
    ["前の sandbox を確かめられない", entry("error", "cannot tell whether a previous sandbox is still running; not starting", { runId: "issue-15", error: "boom" })],
  ];

  for (const [name, e] of repeated) {
    it(`${name}は 10 分間出さず、10 分後にまた出す`, () => {
      const view = createLogView({ color: false });
      assert.notEqual(view(e, NOW), null);
      assert.equal(view(structuredClone(e), after(0, 1)), null);
      assert.equal(view(structuredClone(e), after(9, 59)), null);
      const again = view(structuredClone(e), after(10, 1));
      assert.ok(again?.startsWith("12/30 14:13:23 "), String(again));
      assert.equal(view(structuredClone(e), after(10, 2)), null, "出した時刻から数え直す");
    });
  }

  it("省いた回は、10 分の数え始めを延ばさない", () => {
    const view = createLogView({ color: false });
    view(dependency(), NOW);
    assert.equal(view(dependency(), after(9)), null);
    assert.notEqual(view(dependency(), after(10, 1)), null);
  });

  it("時刻のほかが 1 つでも違えば、すぐに出す。間にほかのログがあっても省く", () => {
    const view = createLogView({ color: false });
    const issue = (over: Record<string, unknown> = {}, more: Partial<Entry> = {}) =>
      entry("error", "failed to get issue; will try again", { runId: "issue-15", error: "fetch failed", ...over }, more);
    assert.notEqual(view(issue(), NOW), null);
    for (const [what, e] of [
      ["error", issue({ error: "timeout" })],
      ["run", issue({ runId: "issue-16" })],
      ["プロジェクト", issue({}, { project: "order-api" })],
      ["別のプロジェクト", issue({}, { project: "user-api" })],
      ["level", { ...issue(), level: "warn" as const }],
      ["message", { ...issue(), message: "failed to get running issue; will try again" }],
      ["項目の追加", issue({ extra: 1 })],
    ] as const) {
      assert.notEqual(view(e, after(0, 1)), null, what);
    }
    assert.equal(view(issue(), after(0, 2)), null);
    assert.notEqual(view(dependency(), after(0, 3)), null);
    assert.notEqual(view(dependency({ dependency: 4 }), after(0, 3)), null);
    assert.equal(view(dependency(), after(0, 4)), null);
  });

  const always: [string, Entry][] = [
    ["run の開始", entry("info", "run started", { runId: "issue-1", mode: "new" })],
    ["停止", stopped("failed")],
    ["完了", entry("info", "run succeeded", { runId: "issue-1", pr: PR })],
    ["再試行の予約", entry("warn", "run failed; retry scheduled", { runId: "issue-1", retries: 1, wait: 10 })],
    ["停止を記録できない", entry("error", "failed to record stop", { runId: "issue-1", message: REASON, error: "EACCES" })],
    ["回答の却下", entry("warn", "reply rejected", { runId: "issue-1", replyId: "r1", reason: "x" })],
  ];
  for (const [name, e] of always) {
    it(`${name}は省かない`, () => {
      const view = createLogView({ color: false });
      assert.notEqual(view(e, NOW), null);
      assert.notEqual(view(structuredClone(e), after(0, 1)), null);
    });
  }
});

describe("出しているログの message に、対応する文がある", () => {
  const src = resolve(import.meta.dirname, "../src");
  const sources = readdirSync(src, { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".ts") && f !== "log-view.ts")
    .map((f) => readFileSync(join(src, f), "utf8"));
  const all = sources.join("\n");
  /** log( や p.log( の呼び出しの、level と message の式 */
  const calls = sources.flatMap((text) =>
    [...text.matchAll(/\b(?:log|projectLog)\??\.?\(\s*"(info|warn|error)",\s*(`(?:[^`\\]|\\.)*`|"(?:[^"\\]|\\.)*"|[A-Za-z_][\w.]*)/g)]
      .map((m) => ({ level: m[1] as Level, expression: m[2]! })),
  );
  const reasons = [...all.matchAll(/scheduleRetry\(\w+, "([^"]+)"\)/g)].map((m) => m[1]!);
  const japanese = /[ぁ-んァ-ヶ一-龠]/;
  /** 読み取れなかった式。describe の中で失敗させても、中のテストが動かないだけで全体は成功になるので、it で調べる */
  const unreadable: string[] = [];
  const messages = calls.flatMap(({ level, expression }): { level: Level; message: string }[] => {
    if (japanese.test(expression)) return []; // もともと日本語のログ
    if (expression === "note") return []; // shim の注意（日本語）
    if (expression === "droppedAliasMessage") return []; // 認証情報の注意（日本語）
    const text = expression.slice(1, -1);
    if (expression.startsWith('"')) return [{ level, message: text }];
    if (text === "${reason}; retry scheduled") return reasons.map((r) => ({ level, message: `${r}; retry scheduled` }));
    if (text === "received ${sig}; stopping children") return ["SIGINT", "SIGTERM", "SIGHUP"].map((s) => ({ level, message: `received ${s}; stopping children` }));
    unreadable.push(expression);
    return [];
  });

  it("ソースから message を読み取れている", () => {
    assert.deepEqual(unreadable, [], "message を読み取れないログがあります。このテストを合わせて直してください");
    assert.ok(messages.length >= 40, `${messages.length} 件`);
    assert.ok(reasons.length >= 2, reasons.join());
    for (const m of ["tick failed", "run started", "run succeeded", "stopped; waiting for human", "run failed; retry scheduled", "failed to report state to herdr"]) {
      assert.ok(messages.some((x) => x.message === m), m);
    }
  });

  it("どの message も、日本語の文になる", () => {
    const meta = {
      runId: "issue-1", issue: 1, dependency: 2, kind: "failed", stopId: "001", message: "reason", error: "boom",
      mode: "new", repo: "o/r", label: "ai:ready", pr: 5, runs: ["issue-1"], retries: 1, wait: 10, failures: 1,
    };
    const missing = messages.filter(({ level, message }) => {
      const text = line(entry(level, message, meta));
      return text.includes(message) || !japanese.test(text);
    });
    assert.deepEqual(missing.map((m) => m.message), []);
  });

  it("error の項目は、文の後に付ける", () => {
    const failures = messages.filter((m) => m.level === "error" || m.message === "failed to report state to herdr");
    const without = failures.filter(({ level, message }) => !line(entry(level, message, { runId: "issue-1", error: "boom-211" })).includes("boom-211"));
    assert.deepEqual(without.map((m) => m.message), []);
  });

  it("「あとでやり直す」エラーは、すべて繰り返しを省く", () => {
    const retried = messages.filter((m) => m.message.endsWith("; will try again"));
    assert.ok(retried.length >= 15, `${retried.length} 件`);
    const shown = retried.filter(({ level, message }) => {
      const view = createLogView({ color: false });
      const e = entry(level, message, { runId: "issue-1", error: "boom" });
      view(e, NOW);
      return view(e, NOW) !== null;
    });
    assert.deepEqual(shown.map((m) => m.message), []);
  });
});
