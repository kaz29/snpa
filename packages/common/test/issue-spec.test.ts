import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { issueSpecPath, issueSpecText, parseSpecLine } from "../src/index.js";

describe("issue の本文を指示書にする", () => {
  it("置き場所は issue の番号で決まる", () => {
    assert.equal(issueSpecPath(12), "docs/specs/issue-12.md");
  });

  const cases: [name: string, body: string, expected: string][] = [
    ["改行をそろえ、前後の空行を除く", "\r\n\r\n# 題\r\n本文\r\n\r\n", "# 題\n本文\n"],
    ["先頭の字下げは残す", "\n    code\n", "    code\n"],
    ["行の途中のコメント", "上限は<!-- 秘密 --> 50 件", "上限は 50 件\n"],
    ["複数行のコメント。中の空行や ``` も一緒に除く", "a\n<!-- 記入の説明\n\n```\nx -->\nb", "a\n\nb\n"],
    ["1 行に 2 つ", "<!-- a -->x<!-- b -->y", "xy\n"],
    ["行頭で閉じ忘れると、画面では最後まで見えない", "見える\n<!-- ここから\n\n見えない", "見える\n"],
    ["行の途中で閉じ忘れると、画面にはそのまま見える", "a <!-- b\n\nc", "a <!-- b\n\nc\n"],
    ["コメントの後の文は残す", "<!--> 見える -->", " 見える -->\n"],
    ["コードブロックの中は、画面に見えるので残す", "```html\n<!-- a -->\n```\n<!-- b -->", "```html\n<!-- a -->\n```\n"],
    ["~~~ の中の ``` では閉じない", "~~~\n```\n<!-- a -->\n~~~\n<!-- b -->z", "~~~\n```\n<!-- a -->\n~~~\nz\n"],
    ["インラインコードは残す", "`<!-- -->` と ``a ` <!-- b -->`` の扱い", "`<!-- -->` と ``a ` <!-- b -->`` の扱い\n"],
    ["\\` はコードにならないので、中のコメントを除く", "\\`<!-- a -->\\`", "\\`\\`\n"],
    ["字下げした ``` は、リストの終わりで閉じることがあるので、コードとみなさない", "- a\n  ```\n\n<!-- b -->c", "- a\n  ```\n\nc\n"],
    ["見えない文字で分けたコメントも除く", "a<\u200b!-- b --\u200b>c\u{e0041}", "ac\n"],
    ["字下げした ``` も、対応する ``` で閉じる", " ```\nx\n```\n<!-- a -->b", " ```\nx\n```\nb\n"],
    ["リストの中の、空行をまたぐコメント", "- <!-- a\n\n  b -->\n\nc", "- \n\nc\n"],
    ["引用の中の、空行をまたぐコメント", "> <!-- a\n>\n> b -->c", "> c\n"],
    ["コメントで始まる行の ` は、コードにならない", "<!-- a -->`<!-- b -->`", "``\n"],
    ["前の行の ` と対になると、後の ` はコードを始めない", "`\n`<!-- a -->`", "`\n``\n"],
    ["処理命令と宣言は、画面と同じく最初の > までを除く", "a<? b > c ?>\n\n<!X d\n\ne>f\n\ng<![CDATA[ h ]]>", "a c ?>\n\nf\n\ng\n"],
    ["行頭で閉じ忘れた処理命令", "a\n\n<? b\n\nc", "a\n"],
    ["文の途中の <? は、段落の中で閉じなければそのまま見える", "a <? b\n\nc ?>", "a <? b\n\nc ?>\n"],
    ["コードブロックの PHP は残す", "```php\n<?php a();\n```\n1. a\n   - b\n     ```php\n     <?php b();\n\n     c();\n     ```\n\nd", "```php\n<?php a();\n```\n1. a\n   - b\n     ```php\n     <?php b();\n\n     c();\n     ```\n\nd\n"],
    ["引用の中のコードブロックも残し、引用の終わりで閉じる", "> ```php\n> <?php a();\n\n<!-- b -->c", "> ```php\n> <?php a();\n\nc\n"],
    ["段落の続きの ~~~ は、コードを始めない", "a\n    ~~~\n    <!-- b -->\n    ~~~", "a\n    ~~~\n    \n    ~~~\n"],
    ["参照定義", "a\n\n[//]: # (b)\n[x]: https://example.com \"c\"\n[y]:\n  <d e>\n  'f\ng'\n\nh", "a\n\n\n\n\n\nh\n"],
    ["リストと引用の中の参照定義、複数行の名前", "- a\n\n  [b]: /c\n\n> [d]: /e\n\n[f\ng]: /h\n\n[^i j]: /k\n\nl", "- a\n\n  \n\n> \n\n\n\n\n\nl\n"],
    ["参照定義にならない行と、コードの中は残す", "[注意]: 上限は 50 件\n- [ ]: a\n\n```\n[x]: /y\n```", "[注意]: 上限は 50 件\n- [ ]: a\n\n```\n[x]: /y\n```\n"],
    ["参照の無い脚注は、続きの段落も除く", "a `[^b]`\n\n[^b]: c\nd\n\n    e\n\nf", "a `[^b]`\n\n\n\nf\n"],
    ["参照のある脚注は残し、同じ名前の 2 つ目は除く", "a[^b]\n\n[^b]: c\n\n[^B]: d\n# e", "a[^b]\n\n[^b]: c\n\n\n# e\n"],
    ["異体字セレクターの並びに隠した文", `葛\u{e0100}を直す${[..."hidden"].map((c) => String.fromCodePoint(0xe0100 + c.charCodeAt(0) - 16)).join("")}`, "葛\u{e0100}を直す\n"],
    ["コメントだけなら空", "<!-- 説明 -->\n \n", ""],
    ["空", "", ""],
  ];
  for (const [name, body, expected] of cases) it(`本文の整形: ${name}`, () => assert.equal(issueSpecText(body), expected));
});

it("本文の整形: 細工した長い本文でも、すぐ終わる", () => {
  const started = Date.now();
  for (const s of ["a<!--".repeat(13_000), `${"a<!--".repeat(13_000)}\n\n-->`, "`".repeat(65_000), "` ``".repeat(16_000),
    "[a]: b (\n".repeat(7_000), "[a\n".repeat(16_000), "[^a]: b\n".repeat(8_000), "a <? ".repeat(13_000), `${"> ".repeat(16_000)}a${"\n".repeat(30_000)}`, `${"* - ".repeat(8_000)}a${"\n".repeat(30_000)}`, "[a]: <".repeat(10_000)]) issueSpecText(s);
  assert.ok(Date.now() - started < 1_000);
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
