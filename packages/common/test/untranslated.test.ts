import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { findUntranslated } from "./untranslated.js";

/*
 * findUntranslated(dir, { exclude }) は、dir の下の .ts / .mjs / .cjs から、t() を通していない日本語の文字列リテラルを
 * { file（dir からの相対パス）, line, text } で返す。
 * AI への指示文は、ファイルごと（exclude）か、直前の行の `// i18n-ignore` で、文ごとに除く。
 */
const roots: string[] = [];
after(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));

function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "snpa-i18n-"));
  roots.push(root);
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), body);
  }
  return root;
}
const lines = (dir: string, options?: { exclude?: string[] }) =>
  findUntranslated(dir, options).map((f) => `${f.file}:${f.line}`).sort();

describe("findUntranslated", () => {
  it("t() を通していない日本語の文字列を、場所と内容を付けて返す", () => {
    const dir = tree({ "a.ts": `const a = 1;\nconst b = "失敗しました";\n` });
    const found = findUntranslated(dir);
    assert.deepEqual(found.map((f) => [f.file, f.line]), [["a.ts", 2]]);
    assert.match(found[0]!.text, /失敗しました/);
  });

  it("テンプレート文字列、全角の記号だけの文字列、下の階層、.mjs と .cjs も見つける", () => {
    const dir = tree({
      "a.ts": "const n = 1;\nexport const a = `${n} 件`;\nexport const b = [1].join(\"、\");\nexport const c = `注意: ${n}`;\n",
      "sub/b.mjs": `export const a = 'カタカナ';\n`,
      "c.cjs": `module.exports = "（なし）";\n`,
    });
    assert.deepEqual(lines(dir), ["a.ts:2", "a.ts:3", "a.ts:4", "c.cjs:1", "sub/b.mjs:1"]);
  });

  it("t() に渡した文字列と、英語だけの文字列と、コメントは返さない", () => {
    const dir = tree({
      "a.ts": [
        `import { t } from "@snpa/common";`,
        `// 日本語のコメント "中の引用符"`,
        `/** 説明 */`,
        `export const a = t("日本語", "English");`,
        "export const b = (n: number) => t(`${n} 件`, `${n} items`);",
        `export const c = (x: boolean) => t(x ? "はい" : "いいえ", x ? "yes" : "no");`,
        `export const d = "only ascii — …";`,
        `export const e = 1; /* 後ろのコメント */`,
      ].join("\n"),
    });
    assert.deepEqual(lines(dir), []);
  });

  it("t() の隣にある文字列は返す", () => {
    const dir = tree({ "a.ts": `const a = t("あ", "a") + "い";\nconst b = format("う");\n` });
    assert.deepEqual(lines(dir), ["a.ts:1", "a.ts:2"]);
  });

  it("AI への指示文は、ファイルの指定か i18n-ignore の印で除く", () => {
    const dir = tree({
      "prompts/p.ts": `export const P = "あなたは担当者";\n`,
      "a.ts": "// i18n-ignore: AI への指示文\nexport const P = `あなたは\n担当者`;\nexport const b = \"画面の文\";\n",
    });
    assert.deepEqual(lines(dir, { exclude: ["prompts/p.ts"] }), ["a.ts:4"]);
    assert.deepEqual(lines(dir), ["a.ts:4", "prompts/p.ts:1"]);
  });
});
