import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import ts from "typescript";

/* t() を通していない日本語の文字列リテラルを探す（docs/i18n.md） */

export interface Untranslated {
  /** 調べたディレクトリからの相対パス */
  file: string;
  line: number;
  text: string;
}

/** ひらがな、カタカナ、漢字、全角の記号と英数字 */
const JAPANESE = /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}\u3000-\u30ff\uff00-\uffef]/u;
const IGNORE = /^\s*\/\/.*i18n-ignore/;

/**
 * dir の下の .ts / .mjs / .cjs を調べる。コメントは対象にしない。
 * AI への指示文は、ファイルごと（exclude。dir からの相対パス）か、直前の行の `// i18n-ignore` で、文ごとに除く。
 */
export function findUntranslated(dir: string, { exclude = [] }: { exclude?: string[] } = {}): Untranslated[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && /\.(ts|mjs|cjs)$/.test(e.name))
    .map((e) => relative(dir, join(e.parentPath, e.name)).split(sep).join("/"))
    .filter((file) => !file.split("/").includes("node_modules") && !exclude.includes(file))
    .sort()
    .flatMap((file) => inFile(file, readFileSync(join(dir, file), "utf8")));
}

function inFile(file: string, code: string): Untranslated[] {
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
  const lines = code.split("\n");
  const lineOf = (node: ts.Node) => source.getLineAndCharacterOfPosition(node.getStart(source)).line;
  const marked = (node: ts.Node) => IGNORE.test(lines[lineOf(node) - 1] ?? "");
  /** リテラル自身か、それを含むいちばん内側の文の直前に、印があるか */
  const ignored = (node: ts.Node) => {
    let statement: ts.Node = node;
    while (!ts.isStatement(statement) && statement.parent) statement = statement.parent;
    return marked(node) || marked(statement);
  };

  const found: Untranslated[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "t") return;
    const parts = ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) ? [node.text]
      : ts.isTemplateExpression(node) ? [node.head.text, ...node.templateSpans.map((s) => s.literal.text)]
      : [];
    if (parts.some((p) => JAPANESE.test(p)) && !ignored(node)) found.push({ file, line: lineOf(node) + 1, text: node.getText(source) });
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}
