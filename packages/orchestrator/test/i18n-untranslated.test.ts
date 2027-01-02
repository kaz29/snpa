import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { findUntranslated } from "../../common/test/untranslated.js";
import { JAPANESE } from "./i18n-helpers.js";

/* orchestrator の文は、すべて t() を通す（docs/specs/issue-174.md）。AI への指示文は、直前の行の i18n-ignore で除く */
const SRC = fileURLToPath(new URL("../src", import.meta.url));

describe("orchestrator の文の訳し忘れ", () => {
  it("t() を通していない日本語の文字列が無い", () => {
    assert.deepEqual(findUntranslated(SRC).map((f) => `${f.file}:${f.line} ${f.text}`), []);
  });

  it("t() の英語の引数に、日本語が混ざっていない", () => {
    const found: string[] = [];
    for (const file of readdirSync(SRC, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts"))) {
      const source = ts.createSourceFile(file, readFileSync(join(SRC, file), "utf8"), ts.ScriptTarget.Latest, true);
      const literals = (node: ts.Node): void => {
        const parts = ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) ? [node.text]
          : ts.isTemplateExpression(node) ? [node.head.text, ...node.templateSpans.map((s) => s.literal.text)] : [];
        if (parts.some((p) => JAPANESE.test(p))) found.push(`${file}: ${node.getText(source)}`);
        ts.forEachChild(node, literals);
      };
      const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "t" && node.arguments[1]) literals(node.arguments[1]);
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
    assert.deepEqual(found, []);
  });
});
