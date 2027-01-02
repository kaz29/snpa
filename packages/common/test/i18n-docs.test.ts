import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
// 手元には、ツールが作った package.json の無いディレクトリ（packages/.claude など）があることがある
const packages = readdirSync(join(ROOT, "packages")).filter((name) => existsSync(join(ROOT, "packages", name, "package.json")));

describe("テストの言語の固定", () => {
  it("各パッケージのテストの script は、SNPA_LANG=ja で動かす", () => {
    for (const name of packages) {
      const { scripts } = JSON.parse(read(`packages/${name}/package.json`));
      for (const [key, command] of Object.entries(scripts as Record<string, string>)) {
        if (/^test(:|$)/.test(key)) assert.match(command, /\bSNPA_LANG=ja\b/, `${name} の ${key}`);
      }
    }
  });

  it("AGENTS.md の、1 つのテストだけを流すコマンドも SNPA_LANG=ja で動かす", () => {
    const line = read("AGENTS.md").split("\n").find((l) => l.includes("--test-name-pattern"));
    assert.match(line ?? "", /SNPA_LANG=ja node --import tsx --test/);
  });
});

describe("多言語対応の文書", () => {
  /** 表の行を、セルに分ける */
  const rows = () => read("docs/i18n.md").split("\n").filter((l) => l.startsWith("|")).map((l) => l.split("|").slice(1, -1).map((c) => c.trim().replaceAll("`", "")));

  it("docs/i18n.md の対訳表に、決められた用語の訳がある", () => {
    const table = rows();
    const terms = ["停止", "質問", "回答", "回答案", "再開", "中止", "却下", "指示書", "確定事項", "仕様分析", "実装", "レビュー", "指摘", "承認", "スタック", "中継", "出口", "注意"];
    for (const term of terms) {
      const row = table.find((cells) => cells[0] === term);
      assert.ok(row, `対訳表に ${term} がありません`);
      assert.match(row[1] ?? "", /[A-Za-z]{2}/, `${term} の英語がありません`);
    }
  });

  it("対訳は、コマンドと README.en.md の英語に合わせる", () => {
    const table = rows();
    for (const [term, english] of [["再開", /resum/i], ["中止", /abort/i], ["指示書", /spec/i], ["実装", /implement/i], ["レビュー", /review/i], ["スタック", /stack/i]] as const) {
      assert.match(table.find((cells) => cells[0] === term)?.[1] ?? "", english, term);
    }
  });

  it("設計書に、言語の決め方と、切り替えた直後に停止が作り直されることを書く", () => {
    const doc = read("docs/i18n.md");
    for (const word of ["SNPA_LANG", "LC_ALL", "LC_MESSAGES", "LANG", "sameOpenStop"]) assert.ok(doc.includes(word), word);
    assert.match(doc, /作り直/);
  });

  it("/snpa-watch のコマンドに付ける言語は、SNPA_LANG=en と書く", () => {
    const lines = read("docs/i18n.md").split("\n").filter((l) => l.includes("/snpa-watch"));
    assert.ok(lines.some((l) => l.includes("SNPA_LANG=en")), lines.join("\n"));
    for (const line of lines) assert.ok(!line.includes("SNPA_LANG=ja"), line);
  });

  it("docs/README.md から案内し、決定は decisions/ の 1 ファイルに書く", () => {
    assert.match(read("docs/README.md"), /\]\(i18n\.md\)/);
    assert.ok(readdirSync(join(ROOT, "docs/decisions")).some((f) => /^D172-[a-z0-9-]+\.md$/.test(f)));
    assert.doesNotMatch(read("docs/decisions.md"), /^\|\s*D172\b/m);
  });

  it("SNPA_LANG は、利用者向けの文書にはまだ載せない", () => {
    const docs = ["README.md", "README.en.md", ...packages.map((p) => `packages/${p}/README.md`)].filter((p) => existsSync(join(ROOT, p)));
    for (const path of docs) assert.doesNotMatch(read(path), /SNPA_LANG/, path);
  });
});
