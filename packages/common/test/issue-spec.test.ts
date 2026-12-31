import assert from "node:assert/strict";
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

describe("本文の、画面に見えない書き方を見つける", () => {
  const found: [name: string, body: string, line: number, kind: "html" | "definition"][] = [
    ["コメント", "a\r\nb<!-- c -->", 2, "html"],
    ["閉じていないコメント", "a <!-- b", 1, "html"],
    ["処理命令", "a\n<? b >\n~~~\n?>\n<!-- c -->", 2, "html"],
    ["宣言と CDATA", "<![CDATA[ a ]]>", 1, "html"],
    ["タグの属性", 'a\n\n<a title="`">b</a>', 3, "html"],
    ["閉じるタグ", "a</details>", 1, "html"],
    ["空白を含む、自動リンクに似たもの", "<https://example.com a>", 1, "html"],
    ["コードブロックの中", "```php\n<?php a();\n```", 2, "html"],
    ["インラインコードの中の型引数", "`List<String>` を返す", 1, "html"],
    ["ワイルドカードの型引数", "Class<?>", 1, "html"],
    ["見えない文字で分けたコメント", "<\u200b!-- a -->", 1, "html"],
    ["空のリスト項目の後のコードブロック", "-\n\n  ~~~\n~~~\n<!-- a -->", 5, "html"],
    ["リストの段落の後の ===", "- a\n===\n  ~~~\n~~~\n~~~\n<!-- b -->", 6, "html"],
    ["表の後の番号付きリスト", "|a|\n|-|\n|b|\n2. ~~~\n   ~~~\n<!-- c -->", 6, "html"],
    ["参照定義", "a\n\n[//]: # (b)", 3, "definition"],
    ["全角空白を含む参照定義", "a\n\n[//]: #　隠した指示　続き", 3, "definition"],
    ["題の中に ~~~ がある参照定義", "[y]: /u\n'f\n~~~\ng'\n~~~\n<!-- a -->", 1, "definition"],
    ["名前が複数行の参照定義", "a\n\n[b\n~~~\nc]: /u", 3, "definition"],
    ["名前にエスケープした括弧がある参照定義", "[a\\]\\[b]: /u", 1, "definition"],
    ["名前が見えない文字だけの参照定義", "[\u200b]: /u", 1, "definition"],
    ["端末の制御列に見せかけた参照定義", "\x1b[2Ja]: /u", 1, "definition"],
    ["リストと引用の中の参照定義", "- a\n\n  > 1. [b]: /u", 3, "definition"],
    ["脚注", "a[^b]\n\n[^b]: c", 3, "definition"],
    ["先に出てくるほうを返す", "[a]: /u\n<b>", 1, "definition"],
  ];
  for (const [name, body, line, kind] of found) it(`見つける: ${name}`, () => assert.deepEqual(findUnseen(body), { line, kind }));

  const clean: [name: string, body: string][] = [
    ["比較と矢印", "a < b、x <= 3、<3、<- 戻る、1<2"],
    ["自動リンク", "<https://example.com/a?b=c>"],
    ["タスクリストとリンク", "- [ ] a\n- [x] b\n- [c](https://example.com)\n\n[d][e]"],
    ["文の途中の名前", "次の [a]: は残す"],
    ["ふつうの本文", "# 題\n\n上限は 50 件[^1]。\n\n```ts\nconst a = b[0];\n```\n\n> 引用\n\n| a | b |\n|---|---|"],
    ["空", ""],
  ];
  for (const [name, body] of clean) it(`見つけない: ${name}`, () => assert.equal(findUnseen(body), null));

  it("理由に行と種類を書き、本文の文は載せない", () => {
    assert.match(unseenReason({ line: 12, kind: "html" }), /12 行目.*HTML/);
    assert.match(unseenReason({ line: 3, kind: "definition" }), /3 行目.*参照定義か脚注/);
  });

  it("細工した長い本文でも、すぐ終わる", () => {
    const started = Date.now();
    for (const s of ["[a\n".repeat(16_000), "[".repeat(65_000), `[${"\\a".repeat(32_000)}`, "> ".repeat(32_000), "1.\n".repeat(20_000), "- [ ] a\n".repeat(8_000), "<https://".repeat(7_000), `<https://${"a".repeat(65_000)}`]) findUnseen(s);
    assert.ok(Date.now() - started < 1_000);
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
