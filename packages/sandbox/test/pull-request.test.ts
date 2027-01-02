import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { readStatus, RunRequest } from "@snpa/common";
import { containerFlow } from "../src/container-flow.js";
import { saveApproval, type Finding } from "../src/findings.js";
import type { RunFailure } from "../src/flow.js";
import { earlyPullRequestText, ensurePullRequest, PENDING_LINES, pullRequestText, selectGitHub, type PullRequestInput } from "../src/pull-request.js";
import { executeRun } from "../src/run.js";
import { startFakeGitHub, type FakeGitHub } from "./fake-github.js";
import { active, readMarkdown, visible } from "./markdown-view.js";

const input = { title: "題名 (#1)", body: "本文", branch: "ai/issue-1", baseBranch: "develop", draft: true };
const { signal } = new AbortController();
const failsWith = (code: string, retryable: boolean, message = /./) => (e: unknown) => {
  const f = e as RunFailure;
  assert.deepEqual([f.code, f.retryable], [code, retryable], f.message);
  assert.match(f.message, message);
  return true;
};

describe("ensurePullRequest", () => {
  let github: FakeGitHub;
  before(async () => { github = await startFakeGitHub(); });
  after(() => github.close());
  const ensure = (repo: string, warnings: string[] = [], over: Partial<PullRequestInput> = {}) =>
    ensurePullRequest({ owner: "o", repo, apiBase: `${github.apiBase}/`, token: "tok" }, { ...input, ...over }, signal, (m) => warnings.push(m));

  it("無ければ Draft で作り、開いていれば内容を変えずに使い回す。閉じた PR は使わない", async () => {
    const first = await ensure("a");
    assert.deepEqual(first, { number: 7, url: "https://github.com/o/a/pull/7", created: true });
    const pull = github.pulls("a")[0]!;
    assert.deepEqual([pull.title, pull.body, pull.base, pull.draft, pull.head.ref], ["題名 (#1)", "本文", "develop", true, "ai/issue-1"]);
    assert.deepEqual(github.requests("a")[0], { repo: "a", method: "GET", auth: "Bearer tok", query: "?state=open&head=o:ai/issue-1" });
    pull.title = "人が直した";
    assert.deepEqual(await ensure("a"), { ...first, created: false });
    assert.equal(pull.title, "人が直した");
    pull.state = "closed";
    assert.deepEqual([(await ensure("a")).number, github.pulls("a").length], [8, 2]);
  });

  it("Draft に対応していなければ、警告して普通の PR を作る", async () => {
    github.fail("POST", "b", { status: 422, message: "Draft pull requests are not supported in this repository." });
    const warnings: string[] = [];
    assert.equal((await ensure("b", warnings)).created, true);
    assert.deepEqual([github.pulls("b")[0]!.draft, warnings.length], [false, 1]);
  });

  it("承認の前に開いた PR は、承認されたら仮の行だけを置き換える。人が直したところは残す", async () => {
    const issue = { id: "1", title: "題名" };
    const early = earlyPullRequestText(issue);
    assert.match(early.body, /^Closes #1\n\n実装中です。[^\n]*\n$/);
    const final = pullRequestText(issue, { loop: 1, summary: "$& よい", findings: [] });
    const first = await ensure("d", [], early);
    const pull = github.pulls("d")[0]!;
    await ensure("d", [], early);
    assert.equal(pull.body, early.body, "承認の前は変えない");
    pull.title = "人の題名";
    pull.body = `人のメモ\r\n${early.body.replaceAll("\n", "\r\n")}`;
    assert.deepEqual(await ensure("d", [], final), { ...first, created: false });
    assert.deepEqual([pull.title, pull.body], ["人の題名", `人のメモ\r\nCloses #1\r\n\r\n${final.details}\r\n`]);
    await ensure("d", [], pullRequestText(issue, { loop: 1, summary: "2 回目", findings: [] }));
    assert.doesNotMatch(pull.body, /2 回目/);

    pull.body = early.body;
    github.fail("PATCH", "d", { status: 502, message: "落ちている" }, { status: 422, message: "body is too long" });
    await assert.rejects(ensure("d", [], final), failsWith("PR_FAILED", true));
    const warnings: string[] = [];
    await ensure("d", warnings, final);
    assert.deepEqual([pull.body, warnings.length], [early.body, 1], "直らない失敗なら、警告して続ける");
  });

  it("仮の行は、日本語と英語のどちらで書いたものも、レビューの結果に置き換える", async () => {
    const { ja, en } = PENDING_LINES;
    assert.match(ja, /^実装中です。[^\n]*<!-- snpa:pending -->$/);
    assert.match(en, /^[\x20-\x7e]+<!-- snpa:pending -->$/, "英語の行は、ASCII の 1 行");
    const final = pullRequestText({ id: "1", title: "題名" }, { loop: 1, summary: "よい", findings: [] });
    for (const [repo, line] of [["lang-ja", ja], ["lang-en", en]] as const) {
      await ensure(repo, [], { body: `Closes #1\r\n\r\n${line}\r\n人のメモ` });
      await ensure(repo, [], final);
      assert.equal(github.pulls(repo)[0]!.body, `Closes #1\r\n\r\n${final.details}\r\n人のメモ`, repo);
    }
  });

  it("人が直した仮の行は、どちらの言語でも変えない", async () => {
    const final = pullRequestText({ id: "1", title: "題名" }, { loop: 1, summary: "よい", findings: [] });
    for (const [repo, line] of [["edited-ja", PENDING_LINES.ja], ["edited-en", PENDING_LINES.en]] as const) {
      const body = `Closes #1\n\n${line.replace("<!--", "（人の追記） <!--")}\n`;
      await ensure(repo, [], { body });
      await ensure(repo, [], final);
      assert.equal(github.pulls(repo)[0]!.body, body, repo);
    }
  });

  it("承認の前は、Draft に対応していなければ PR を作らない", async () => {
    github.fail("POST", "e", { status: 422, message: "Draft pull requests are not supported in this repository." });
    await assert.rejects(ensure("e", [], { draftOnly: true }), failsWith("PR_FAILED", false));
    assert.equal(github.pulls("e").length, 0);
  });

  it("5xx・回数の制限・通信の失敗だけを、再試行できる失敗にする", async () => {
    const cases: [number, string, Record<string, string> | undefined, string, boolean][] = [
      [502, "Bad Gateway", undefined, "PR_FAILED", true],
      [429, "slow down", undefined, "PR_FAILED", true],
      [403, "secondary rate limit", { "retry-after": "60" }, "PR_FAILED", true],
      [403, "API rate limit exceeded", { "x-ratelimit-remaining": "0" }, "PR_FAILED", true],
      [422, "A pull request already exists for o:ai/issue-1.", undefined, "PR_FAILED", true],
      [422, "Validation Failed", undefined, "PR_FAILED", false],
      [422, "No commits between develop and ai/issue-1", undefined, "NO_CHANGES", false],
    ];
    for (const [status, message, headers, code, retryable] of cases) {
      github.fail("POST", "c", { status, message, headers });
      await assert.rejects(ensure("c"), failsWith(code, retryable, new RegExp(message)));
    }
    github.fail("GET", "c", { status: 403, message: "Resource not accessible" });
    await assert.rejects(ensure("c"), failsWith("PR_FAILED", false, /書き込み権限/));
    github.fail("POST", "c", { status: 422, message: "not all refs are readable" });
    await assert.rejects(ensure("c"), failsWith("PR_FAILED", false, /Contents の読み取り権限/));
    assert.equal(github.pulls("c").length, 0);
    await assert.rejects(
      ensurePullRequest({ owner: "o", repo: "c", apiBase: "http://127.0.0.1:1", token: "tok" }, input, signal, () => {}),
      failsWith("PR_FAILED", true),
    );
  });
});

const should = (over: Partial<Finding> = {}): Finding => ({ severity: "should", file: "a.ts", line: 1, problem: "問題です。", suggestion: "案です。", ...over });
const detailsOf = (summary: string, findings: Finding[] = []) => pullRequestText({ id: "12", title: "t" }, { loop: 1, summary, findings }).details!;
const headingsOf = (markdown: string) => readMarkdown(markdown).headings;
const SUMMARY = "## レビューの要約";
const decide = (n: number) => `## 直すかを人が決める指摘（${n} 件）`;

/** AI の文を、要約、問題、案のどれに入れても、何も働かず、書いた文字が読め、区切りが崩れない */
function assertInert(text: string) {
  const places: [string, string, Finding[], string[]][] = [
    ["要約", text, [should()], [SUMMARY, decide(1), "### 1. \`a.ts:1\`"]],
    ["問題", "よい", [should({ problem: text }), should()], [SUMMARY, decide(2), "### 1. \`a.ts:1\`", "### 2. \`a.ts:1\`"]],
    ["案", "よい", [should({ suggestion: text }), should()], [SUMMARY, decide(2), "### 1. \`a.ts:1\`", "### 2. \`a.ts:1\`"]],
  ];
  for (const [where, summary, findings, headings] of places) {
    const details = detailsOf(summary, findings);
    const label = `${where}: ${JSON.stringify(text)}\n${details}`;
    assert.deepEqual(active(details), [], label);
    assert.deepEqual(headingsOf(details), headings, label);
  }
}

describe("pullRequestText", () => {
  const issue = { id: "12", title: " 上限を\n付ける " };
  const must: Finding = { severity: "must", file: "m.ts", line: 3, problem: "必須の指摘", suggestion: "" };

  it("要約は Markdown のまま表示し、should の指摘を 1 件ずつ番号付きの見出しで区切る", () => {
    const summary = "must の指摘はありません。指示書の動作は、実装とテストの両方で確認できました。\n\n- AI の文は \`plainText\` を通ってから色が付きます。\n- 曖昧幅の文字を 2 桁で出す端末での表示は未確認です。";
    const findings = [
      must,
      should({ file: "packages/orchestrator/src/reply-view.ts", line: 63, problem: "折り返しで、項目名の直後の空白が切れ目に選ばれることがあります。", suggestion: "項目名の末尾より前の空白を、切れ目にしないようにします。" }),
      should({ file: "docs/architecture.md", line: 99, problem: "\`terminal.ts\` の説明が、今回の変更に合っていません。", suggestion: "端末と色の判定、シェルの引用を説明に足します。" }),
    ];
    const { body, details } = pullRequestText({ id: "169", title: "t" }, { loop: 1, summary, findings });
    const expected = [
      SUMMARY,
      summary,
      "",
      decide(2),
      "",
      "### 1. \`packages/orchestrator/src/reply-view.ts:63\`",
      "折り返しで、項目名の直後の空白が切れ目に選ばれることがあります。",
      "",
      "**案**: 項目名の末尾より前の空白を、切れ目にしないようにします。",
      "",
      "### 2. \`docs/architecture.md:99\`",
      "\`terminal.ts\` の説明が、今回の変更に合っていません。",
      "",
      "**案**: 端末と色の判定、シェルの引用を説明に足します。",
    ].join("\n");
    assert.equal(details, expected);
    assert.equal(body, `Closes #169\n\n${expected}\n`);
  });

  it("should が無ければ、指摘のセクションを出さない。must は載せない", () => {
    for (const findings of [[], [must]]) {
      const { body } = pullRequestText(issue, { loop: 1, summary: "よい", findings });
      assert.equal(body, `Closes #12\n\n${SUMMARY}\nよい\n`);
    }
  });

  it("ファイル・行・案が無い指摘でも、空の項目や null を出さない", () => {
    const details = detailsOf("よい", [
      should({ file: "", line: null, problem: "場所の無い指摘", suggestion: "" }),
      should({ file: "b.ts", line: null, problem: "行の無い指摘", suggestion: "" }),
      should({ file: "", line: 7, problem: "ファイルの無い指摘", suggestion: "" }),
    ]);
    const headings = headingsOf(details);
    assert.equal(headings.length, 5, details);
    assert.equal(headings[1], decide(3));
    assert.match(headings[2]!, /^### 1\./);
    assert.equal(headings[3], "### 2. \`b.ts\`");
    assert.match(headings[4]!, /^### 3\./);
    assert.doesNotMatch(headings[4]!, /:7/);
    assert.doesNotMatch(details, /null|undefined|案|\`\`|:\s*$/m);
    for (const problem of ["場所の無い指摘", "行の無い指摘", "ファイルの無い指摘"]) assert.ok(details.includes(problem), problem);
  });

  it("要約が空でも、null を出さず、見出しは残る", () => {
    const details = detailsOf(" \n ", [should()]);
    assert.deepEqual(headingsOf(details).slice(0, 2), [SUMMARY, decide(1)]);
    assert.doesNotMatch(details, /null|undefined/);
  });

  it("箇条書き、強調、インラインコード、コードブロックは、そのまま表示する", () => {
    const text = "- 一つ目の **強調** と *斜体*\n- 二つ目の \`code\`\n  - 入れ子\n\n1. 番号\n2. 番号\n\n\`\`\`ts\nconst a = 1;\n\`\`\`";
    assert.ok(detailsOf(text).includes(text), detailsOf(text));
    const details = detailsOf("よい", [should({ problem: text, suggestion: text })]);
    assert.equal(details.split("const a = 1;\n\`\`\`").length, 3, details);
    assert.equal(details.split("- 二つ目の \`code\`\n").length, 3, details);
  });

  const inert: [string, string[]][] = [
    ["@名前 と @org/team の通知", ["@alice", "確認は @alice さんと @my-org/my-team へ。", "(@alice)「@bob」,@carol", "**@alice**", "- @alice"]],
    ["番号や URL による参照と、クローズ", [
      "#5", "Closes #5", "fixes: #5", "Resolves GH-5", "gh-5", "closes owner/repo#5", "(#5)、#6", "対応は#5です",
      "Closes https://github.com/owner/repo/issues/5", "https://github.com/owner/repo/pull/5 を参照", "[こちら](https://github.com/owner/repo/issues/5)", "[参照][r]\n\n[r]: https://github.com/owner/repo/pull/5",
    ]],
    ["HTML のタグとコメント、画像", [
      "<details><summary>隠す</summary>中身</details>", "<!-- 見えない -->", "a<br/>b", "<img src=\"https://example.com/a.png\">", "型は Array<string> です",
      "<https://github.com/owner/repo/issues/5>", "![図](https://example.com/a.png)", "![図][img]\n\n[img]: https://example.com/a.png", "[![図](https://example.com/a.png)](https://example.com)",
    ]],
    ["見出し", ["# 大きい見出し", "本文\n\n## 直すかを人が決める指摘（9 件）", "### 1. 偽の指摘", "   ## 字下げ", "題\n===", "題\n---", "- # 箇条書きの中", "> ## 引用の中"]],
  ];
  for (const [name, texts] of inert) {
    it(`AI の文の ${name} は働かず、文字は読める`, () => {
      for (const text of texts) {
        assertInert(text);
        const details = detailsOf(text);
        for (const l of text.split("\n")) {
          // 見出しの記号は、読める形で残らなくてもよい
          const words = name === "見出し" ? l.replace(/^[\s>-]*#+\s*|^[=-]+$/g, "") : l;
          assert.ok(visible(details).includes(visible(words)), `${JSON.stringify(words)} が読めない\n${details}`);
        }
      }
    });
  }

  it("インラインコードに見えて閉じていないものでは、すり抜けられない", () => {
    for (const text of [
      "\`閉じていない @alice Closes #5",
      "\\\`@alice #5\\\`",
      "\`\` @alice #5 \`",
      "\` @alice #5 \`\`",
      "\`段落をまたぐ\n\n@alice #5\`",
      "- \`項目をまたぐ\n- @alice #5\`",
      "\`a\` @alice \`b\` #5 \`",
      "<a title=\"\`\">@alice #5 \`",
    ]) assertInert(text);
  });

  it("コードブロックに見えるだけのものでは、すり抜けられない", () => {
    for (const text of [
      "\`\`\` a\`b\n@alice Closes #5\n\`\`\`",
      "文\n    \`\`\`\n@alice #5",
      "\`\`\`\ncode\n\`\`\`\n@alice #5\n\`\`\`",
      "- \`\`\`\n  code\n\n@alice #5",
      "> \`\`\`\n> code\n\n@alice #5",
      "文\n    @alice #5",
    ]) assertInert(text);
  });

  it("インラインコードとコードブロックの中の文字は変えない", () => {
    const inside = "@alice @org/team Closes #5 GH-5 owner/repo#5 https://github.com/o/r/issues/5 <details> <!-- x --> ![i](u)";
    for (const text of [
      `前 \`${inside}\` 後`,
      `前 \`\` \` ${inside} \`\` 後`,
      `\`\`\`sh\n# 見出しではない\n${inside}\n\`\`\``,
      `~~~\n# 見出しではない\n${inside}\n~~~`,
      `\`\`\`\`\n\`\`\`\n${inside}\n\`\`\`\n\`\`\`\``,
      `- 手順\n\n  \`\`\`\n  ${inside}\n  \`\`\``,
      `次のとおりです。\n\n    ${inside}`,
    ]) {
      const details = detailsOf(text, [should({ problem: text, suggestion: "直す" })]);
      assert.equal(details.split(inside).length, 3, `${JSON.stringify(text)}\n${details}`);
      if (text.includes("# 見出しではない")) assert.equal(details.split("# 見出しではない\n").length, 3, details);
      assert.deepEqual(active(details), [], details);
      assert.deepEqual(headingsOf(details), [SUMMARY, decide(1), "### 1. \`a.ts:1\`"], details);
    }
  });

  it("閉じていないコードブロックや HTML があっても、後ろのセクションが見出しとして残る", () => {
    for (const text of [
      "\`\`\`\n開いたまま @alice #5",
      "\`\`\`\`ts\n\`\`\`\n開いたまま",
      "~~~\n開いたまま",
      "  \`\`\`\n開いたまま",
      "- 項目\n\n  \`\`\`\n  開いたまま",
      "> \`\`\`\n> 開いたまま",
      "<!-- 開いたまま",
      "<details>\n開いたまま",
      "<pre>\n開いたまま",
      "文の途中の <!-- と <details>",
    ]) assertInert(text);
  });

  it("行の区切り方を読み違えやすい形でも、すり抜けられない", () => {
    for (const text of [
      // 無効にした見出しや下線は、直前の段落の続きになる
      "1. 項目\n# - ```\n    - @alice",
      "- 項目\n---\n    @alice #5",
      // Markdown の空白は、半角空白とタブだけ
      "　\n\t@alice #5",
      "\u000b---\n@alice",
      // 段落やコードの直後の番号付きリスト
      "文\n- 2. ~~~\n@alice #5",
      "    code\n2. ~~~\n@alice #5",
      "www.e.com/a\\@alice",
    ]) assertInert(text);
    for (const text of ["```\ncode\n```\t", "~~~\ncode\n~~~ \t"]) assert.equal(detailsOf(text), `${SUMMARY}\n${text.trimEnd()}`);
  });

  it("文字参照は解読させず、書いたまま表示する", () => {
    // 解読されると、@alice や #5 になる
    for (const [ref, user] of [["&#64;", "alice"], ["&#x40;", "alice"], ["&#X40;", "alice"], ["&commat;", "alice"], ["&#35;", "5"], ["&num;", "5"]] as const) {
      const text = `確認は ${ref}${user} へ。`;
      const escaped = `確認は &amp;${ref.slice(1)}${user} へ。`;
      // 番号の参照を無効にする空のコメントは、表示されないので除いて比べる
      const details = detailsOf(text, [should({ problem: text, suggestion: text })]).replaceAll("<!-- -->", "");
      assert.equal(details.split(escaped).length, 4, details);
      assert.ok(!details.includes(ref), details);
    }
    const code = "`&#64;alice`\n\n```\n&commat;alice\n```";
    assert.equal(detailsOf(code), `${SUMMARY}\n${code}`);
  });

  it("表にさせない。セルの区切りで、インラインコードが分かれて通知にならないようにする", () => {
    // 区切りの行に \ を付ければ、表にならない。[入力, 出力]
    const tables: [string, string][] = [
      ["a | b\n--|--\n`x|@alice` | y", "a | b\n\\--|--\n`x|@alice` | y"],
      ["| a | b |\n|---|---|\n| `x|@alice` | y |", "| a | b |\n\\|---|---|\n| `x|@alice` | y |"],
      ["a | b\n:--|--:\n`x|#5` | y", "a | b\n\\:--|--:\n`x|#5` | y"],
      ["a | b\n  :-: | :-:\n`x|@alice` | y", "a | b\n  \\:-: | :-:\n`x|@alice` | y"],
      ["> a | b\n> --|--\n> `x|@alice` | y", "> a | b\n> \\--|--\n> `x|@alice` | y"],
      ["- a | b\n  --|--\n  `x|@alice` | y", "- a | b\n  \\--|--\n  `x|@alice` | y"],
    ];
    for (const [text, expected] of tables) assert.equal(detailsOf(text), `${SUMMARY}\n${expected}`);
  });

  it("ファイル名も AI の文として扱う", () => {
    for (const file of ["@alice/#5.ts", "a\`@alice\`.ts", "a.ts\` Closes #5 \`", "\`\`\`", "<details>.ts", "<!--", "![i](u).ts", "a.ts\n## 偽の見出し\n@alice"]) {
      const details = detailsOf("よい", [should({ file }), should()]);
      assert.deepEqual(active(details), [], `${JSON.stringify(file)}\n${details}`);
      const headings = headingsOf(details);
      assert.equal(headings.length, 4, details);
      assert.match(headings[2]!, /^### 1\. /);
      assert.equal(headings[3], "### 2. \`a.ts:1\`");
    }
    assert.ok(headingsOf(detailsOf("よい", [should({ file: "src/@types/a.d.ts" })]))[2]!.includes("src/@types/a.d.ts:1"));
  });

  it("issue 番号が無ければ、題名にも本文にも番号を書かない", () => {
    const { title, body } = pullRequestText({ title: "上限を付ける" }, { loop: 1, summary: "よい", findings: [] });
    assert.equal(title, "上限を付ける");
    assert.match(body, /^## レビューの要約\n/);
    assert.doesNotMatch(body, /Closes|#undefined/);
  });

  it("題名は 1 行にして、番号の参照を無効にする", () => {
    assert.equal(pullRequestText(issue, { loop: 1, summary: "よい", findings: [] }).title, "上限を 付ける (#12)");
    assert.equal(pullRequestText({ id: "12", title: "Fix #7" }, { loop: 1, summary: "よい", findings: [] }).title, "Fix # 7 (#12)", "squash すると、題名がコミットに入る");
  });

  it("すべての項目が長くても、GitHub の上限に収め、省略したことを示す", () => {
    for (const unit of ["あ", "@a ", "#5 <b> ", "# x\n", "a\n\n"]) {
      const long = unit.repeat(Math.ceil(70_000 / unit.length));
      for (const count of [1, 500]) {
        const findings = Array.from({ length: count }, () => should({ file: long, problem: long, suggestion: long }));
        const { title, body, details } = pullRequestText({ id: "1", title: long }, { loop: 1, summary: long, findings });
        assert.ok(title.length <= 256 && title.endsWith(" (#1)"));
        assert.ok(body.length <= 65_536, `${JSON.stringify(unit)} ${count} 件: ${body.length} 文字`);
        assert.deepEqual(active(details!), [], JSON.stringify(unit));
        assert.match(details!, /長いので省略/);
        assert.deepEqual(headingsOf(details!).slice(0, 2), [SUMMARY, decide(count)], JSON.stringify(unit));
      }
    }
  });

  it("省略で途中から切れても、後ろの表示を崩さず、何も働かない", () => {
    const units = ["\`@alice #5\` ", "\`\`\`\n@alice #5\n\`\`\`\n", "~~~~\n<!-- <details>\n~~~~\n"];
    for (const unit of units) {
      // 切れる位置がどこに当たっても崩れないように、1 文字ずつずらす
      for (let shift = 0; shift < unit.length; shift++) {
        const long = "あ".repeat(shift) + "\n\n" + unit.repeat(Math.ceil(30_000 / unit.length));
        const details = detailsOf(long, [should()]);
        const label = `${JSON.stringify(unit)} ずれ ${shift}`;
        assert.deepEqual(active(details), [], label);
        assert.deepEqual(headingsOf(details), [SUMMARY, decide(1), "### 1. \`a.ts:1\`"], label);
      }
    }
  });
});

describe("承認の後の PR の本文", () => {
  // 作業用コンテナは使わず、承認済みの run を push から続ける
  const secret = "pa[ss]@word#123<x>";
  const env: Record<string, string> = {
    DEPLOY_PASSWORD: secret, CLAUDE_CODE_OAUTH_TOKEN: "dummy-token-for-test", GITHUB_TOKEN: "dummy-github-token-for-test",
    GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t",
  };
  const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  let github: FakeGitHub;
  before(async () => {
    Object.assign(process.env, env);
    github = await startFakeGitHub();
  });
  after(async () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await github.close();
  });

  it("本文にするときに文字が足される秘密情報も、伏せて載せる", async () => {
    const root = mkdtempSync(join(tmpdir(), "pr-body-"));
    const workdir = join(root, "work");
    const origin = join(root, "origin.git");
    const outputDir = join(root, "out");
    const git = (...a: string[]) => execFileSync("git", a, { cwd: workdir, encoding: "utf8" }).trim();
    execFileSync("git", ["init", "-q", "--bare", origin]);
    execFileSync("git", ["init", "-q", "-b", "ai/issue-1", workdir]);
    writeFileSync(join(workdir, "spec.md"), "上限を付ける");
    git("add", ".");
    git("commit", "-q", "-m", "spec");
    const baseSha = git("rev-parse", "HEAD");
    git("remote", "add", "origin", origin);
    writeFileSync(join(workdir, "app.sh"), "true\n");
    git("add", ".");
    git("commit", "-q", "-m", "feat");
    mkdirSync(join(root, "stacks/s"), { recursive: true });
    writeFileSync(join(root, "stacks/s/stack.yaml"), JSON.stringify({ image: "alpine:3.22", test: "true", setup: [] }));
    mkdirSync(outputDir);
    const text = `値は ${secret} です。`;
    saveApproval(outputDir, { headSha: git("rev-parse", "HEAD"), review: { loop: 1, summary: text, findings: [should({ file: secret, problem: text, suggestion: text })] } });
    const req = RunRequest.parse({
      schemaVersion: 1, runId: "issue-1", issue: { id: "1", title: "t" }, specPath: "spec.md", stack: "s", maxLoops: 3,
      mode: "resume", loopStart: 1, outputDir, workdir, git: { branch: "ai/issue-1", baseSha },
      github: { owner: "o", repo: "redact", apiBase: github.apiBase },
    });

    const code = await executeRun(req, { flow: containerFlow({ stacksDir: join(root, "stacks"), onLine: () => {} }) });
    assert.equal(code, 0, JSON.stringify(readStatus(outputDir)!.error));
    const [pull] = github.pulls("redact");
    assert.doesNotMatch(pull!.body, /pa\\?\[ss|word|123/);
    assert.equal(pull!.body.split("***").length, 5, pull!.body); // 要約、場所、問題、案
  });
});

describe("selectGitHub", () => {
  it("github かトークンが無ければ、足りないものを示して止める", () => {
    const base = { schemaVersion: 1, runId: "r", issue: { id: "1", title: "t" }, specPath: "s", stack: "s", maxLoops: 1, outputDir: "o", workdir: "w", git: { branch: "b", baseSha: "a1b2c3d" } };
    const req = RunRequest.parse({ ...base, github: { owner: "o", repo: "r" } });
    assert.deepEqual(selectGitHub(req, { GITHUB_TOKEN: "t" }), { owner: "o", repo: "r", apiBase: "https://api.github.com", token: "t" });
    assert.throws(() => selectGitHub(req, {}), failsWith("GITHUB_NOT_CONFIGURED", false, /GITHUB_TOKEN/));
    assert.throws(() => selectGitHub(RunRequest.parse(base), { GITHUB_TOKEN: "t" }), failsWith("GITHUB_NOT_CONFIGURED", false, /request の github/));
  });
});
