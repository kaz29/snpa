import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { findUnseen, issueSpecPath, issueSpecText, parseSpecLine, unseenReason } from "../src/index.js";

describe("issue の本文を指示書にする", () => {
  it("置き場所は issue の番号で決まる", () => {
    assert.equal(issueSpecPath(12), "docs/specs/issue-12.md");
  });

  const cases: [name: string, body: string, expected: string][] = [
    ["改行をそろえ、前後の空行を除く", "\r\n\r\n# 題\r\n本文\r\n\r\n", "# 題\n本文\n"],
    ["先頭の字下げは残す", "\n    code\n", "    code\n"],
    ["見えない文字を除く", "a\u200bb\u{e0041}", "ab\n"],
    ["異体字セレクターの並びに隠した文", `葛\u{e0100}を直す${[..."hidden"].map((c) => String.fromCodePoint(0xe0100 + c.charCodeAt(0) - 16)).join("")}`, "葛\u{e0100}を直す\n"],
    ["空白だけなら空", " \n\u200b\n", ""],
    ["空", "", ""],
  ];
  for (const [name, body, expected] of cases) it(`本文の整形: ${name}`, () => assert.equal(issueSpecText(body), expected));
});

/** GitHub の Markdown の変換 API で作った、本物の表示結果（fixtures/README.md） */
const fixtures = JSON.parse(readFileSync(new URL("./fixtures/github-body-html.json", import.meta.url), "utf8")) as {
  name: string;
  pass: boolean;
  body: string;
  html: string;
}[];
const fixture = (name: string) => fixtures.find((f) => f.name === name) ?? assert.fail(`データが無い: ${name}`);

const stops = (body: string, html: string | undefined) => assert.ok(findUnseen(body, html), "止まるはず");
const passes = (body: string, html: string | undefined) => assert.equal(findUnseen(body, html), null);
const reasonOf = (body: string, html: string | undefined) => {
  const unseen = findUnseen(body, html);
  assert.ok(unseen, "止まるはず");
  return unseenReason(unseen);
};

describe("本文の書き方を、GitHub の表示結果と比べる", () => {
  for (const { name, pass, body, html } of fixtures) {
    it(`${pass ? "通る" : "止まる"}: ${name}`, () => (pass ? passes : stops)(body, html));
  }

  const clean: [name: string, body: string][] = [
    ["比較と矢印", "a < b、x <= 3、<3、<- 戻る、1<2"],
    ["自動リンク", "<https://example.com/a?b=c>"],
    ["タスクリストとリンク", "- [ ] a\n- [x] b\n- [c](https://example.com)\n\n[d][e]"],
    ["文の途中の名前", "次の [a]: は残す"],
    ["ふつうの本文", "# 題\n\n上限は 50 件[^1]。\n\n```ts\nconst a = b[0];\n```\n\n> 引用\n\n| a | b |\n|---|---|"],
    ["書き方の無い本文の、< の文字参照", "a &lt; b と &#60; と &#x3c;"],
    ["空", ""],
  ];
  for (const [name, body] of clean) {
    it(`書き方が無ければ、表示結果が無くても通る: ${name}`, () => {
      passes(body, undefined);
      passes(body, "");
    });
  }

  it("書き方があるのに表示結果が無ければ、通さない", () => {
    for (const { body } of fixtures) stops(body, undefined);
  });

  // ここから下の一部は、本物の結果をつなぐか、GitHub が作らない形に変えて、数え方を確かめる
  const code = fixture("インラインコードの引数");

  it("コードの中と外の両方にあれば、足りない分があるので止まる", () => {
    const comment = fixture("コメント");
    stops(`${code.body}\n\n${comment.body}`, `${code.html}\n${comment.html}`);
    const definition = fixture("参照定義");
    stops(`${code.body}\n\n${definition.body}`, `${code.html}\n${definition.html}`);
  });

  it("コードの中に複数あれば、すべて表示されていれば通る", () => {
    const type = fixture("インラインコードの中の型引数");
    const block = fixture("コードブロックの中の参照定義");
    passes(`${code.body}\n\n${type.body}\n\n${block.body}`, `${code.html}\n${type.html}\n${block.html}`);
  });

  for (const ref of ["&lt;", "&lt", "&LT;", "&#60;", "&#60", "&#0060;", "&#x3c;", "&#x3c", "&#X3C;", "&#x003C"]) {
    it(`HTML の書き方と < の文字参照があれば、数が合っても止まる: ${ref}`, () => stops(`${code.body}\n\n${ref}`, code.html));
  }

  it("参照定義だけなら、< の文字参照があっても、数が合えば通る", () => {
    const block = fixture("コードブロックの中の参照定義");
    passes(`${block.body}\n\na &lt; b`, `${block.html}\n<p dir="auto">a &lt; b</p>`);
  });

  for (const tag of ["<pre>", "<code>", "<PRE>", "<Code class=a>"]) {
    it(`本文に ${tag} の文字列があれば、コードの中で数が合っても止まる`, () => {
      const escaped = tag.replace("<", "&lt;").replace(">", "&gt;");
      const reason = reasonOf(`\`${tag}\``, `<p dir="auto"><code class="notranslate">${escaped}</code></p>`);
      assert.match(reason, /pre/i);
      assert.match(reason, /code/i);
      assert.match(reason, /Markdown/);
    });
  }

  const pre = (inner: string) => `<pre class="notranslate"><code class="notranslate">${inner}\n</code></pre>`;

  it("入れ子の pre と code は、1 回だけ数える", () => {
    passes("```\n<b>\n```", pre("&lt;b&gt;"));
    stops("```\n<b>\n```\n\n<i>", pre("&lt;b&gt;"));
    passes("```\n[x]: /u\n```", pre("[x]: /u"));
    stops("```\n[x]: /u\n```\n\n[y]: /u", pre("[x]: /u"));
  });

  it("数は種類ごとに比べる", () => {
    stops("[x]: /u", pre("&lt;a&gt;"));
    stops("<a>", pre("[x]: /u"));
  });

  it("表示結果の文字参照は、1 回だけ戻す", () => {
    stops("`<b>`\n\n<i>", '<p dir="auto"><code class="notranslate">&lt;b&gt; &amp;lt;i&amp;gt;</code></p>');
  });

  it("見えない文字は、本文と表示結果の両方から除いて数える", () => {
    passes("`<\u200bb>`", '<p dir="auto"><code class="notranslate">&lt;\u200bb&gt;</code></p>');
  });

  it("表示結果の pre と code の対応が取れなければ止まる", () => {
    const block = fixture("コードブロックの中");
    for (const html of [
      block.html.replace("</pre>", ""),
      block.html.replace(/<pre[^>]*>/, ""),
      code.html.replace("</code>", ""),
      `${code.html}</code>`,
      `${code.html}<pre>`,
      code.html.replace("</code>", "</pre>"),
    ]) {
      stops(html.includes("php") ? block.body : code.body, html);
    }
  });

  it("理由に、当たった行をすべて書き、本文の文は載せない", () => {
    const lines = Array.from({ length: 60 }, () => "あ");
    lines[11] = "秘密A <!-- 秘密B -->";
    lines[33] = "`<x秘密C>`";
    lines[55] = "[秘密D]: /secret";
    const reason = reasonOf(lines.join("\r\n"), '<p dir="auto">あ</p>');
    for (const n of [12, 34, 56]) assert.match(reason, new RegExp(`(?<!\\d)${n}(?!\\d)`), reason);
    for (const n of [11, 13, 33, 57]) assert.doesNotMatch(reason, new RegExp(`(?<!\\d)${n}(?!\\d)`), reason);
    assert.match(reason, /HTML/);
    assert.match(reason, /参照定義/);
    assert.doesNotMatch(reason, /秘密|secret/);
  });

  it("理由は、コードに入れる直し方を先に書き、コードの行も並ぶことを添える", () => {
    const reason = reasonOf("a <dir> b", fixture("コードの外の引数").html);
    assert.match(reason, /コード[^。\n]*入れ/);
    assert.match(reason, /コード[^。\n]*行も/);
  });

  it("細工した長い本文や表示結果でも、すぐ終わる", () => {
    const started = Date.now();
    for (const s of ["[a\n".repeat(16_000), "[".repeat(65_000), `[${"\\a".repeat(32_000)}`, "> ".repeat(32_000), "1.\n".repeat(20_000), "- [ ] a\n".repeat(8_000), "<https://".repeat(7_000), `<https://${"a".repeat(65_000)}`, "<a\n".repeat(20_000)]) {
      findUnseen(s, undefined);
      findUnseen(s, code.html);
    }
    for (const html of ["<".repeat(65_000), "<pre".repeat(16_000), "<pre>".repeat(13_000), "<code>".repeat(10_000) + "</code>".repeat(10_000), `<pre>${"&".repeat(65_000)}</pre>`, "<a ".repeat(20_000), '<a b="'.repeat(10_000)]) {
      findUnseen(code.body, html);
    }
    assert.ok(Date.now() - started < 2_000);
  });
});

describe("本文の spec: の行", () => {
  const cases: [body: string, expected: ReturnType<typeof parseSpecLine>][] = [
    ["説明\nspec: docs/a.md\n", { path: "docs/a.md" }],
    ["説明\r\n  Spec:docs/a.md  \r\n", { path: "docs/a.md" }],
    ["```\nspec: docs/a.md\n```", { path: "docs/a.md" }], // 以前から、コードブロックの中でも読む
    ["spec: ../x.md", { path: "../x.md" }], // 使えるパスかは、呼び出し側が見る
    ["なし", null],
    ["この spec: は行の途中", null],
    ["spec:\n", "invalid"],
    ["spec: docs/a b.md", "invalid"],
    ["spec:\ndocs/a.md", "invalid"], // 次の行は見ない
    ["```yaml\nkind: Pod\nspec:\n  containers:\n```\n", null],
    ["- 例\n  ~~~yaml\n  spec:\n    replicas: 3\n  ~~~\n", null],
    ["```yaml\nspec:\n```\nspec:", "invalid"],
  ];
  for (const [body, expected] of cases) it(JSON.stringify(body), () => assert.deepEqual(parseSpecLine(body), expected));
});
