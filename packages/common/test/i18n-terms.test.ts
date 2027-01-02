import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

/* 英訳の用語と、i18n-docs.test.ts が対象にするディレクトリ（docs/specs/issue-289.md） */

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));

describe("英訳の用語", () => {
  it("packages の各 src の英語の文では、作業ブランチを work branch でなく working branch と書く", () => {
    const found: string[] = [];
    for (const name of readdirSync(join(ROOT, "packages"))) {
      let files: string[];
      try {
        files = readdirSync(join(ROOT, "packages", name, "src"), { recursive: true, encoding: "utf8" });
      } catch {
        continue; // src の無いディレクトリ
      }
      for (const file of files.filter((f) => f.endsWith(".ts"))) {
        const path = join("packages", name, "src", file);
        readFileSync(join(ROOT, path), "utf8").split("\n").forEach((line, i) => {
          if (/\bwork branch/i.test(line)) found.push(`${path}:${i + 1}`);
        });
      }
    }
    assert.deepEqual(found, []);
  });
});

describe("テストの言語の固定を調べる対象", () => {
  /** i18n-docs.test.ts を仮のリポジトリに写し、言語の固定を調べるテストだけを流す */
  function check(scripts: Record<string, string>) {
    const root = mkdtempSync(join(tmpdir(), "i18n-docs-"));
    try {
      const testDir = join(root, "packages", "sample", "test");
      mkdirSync(testDir, { recursive: true });
      // Claude Code が作るような、package.json の無いディレクトリ
      mkdirSync(join(root, "packages", ".claude", ".cc-writes"), { recursive: true });
      writeFileSync(join(root, "packages", "sample", "package.json"), JSON.stringify({ type: "module", scripts }));
      const file = join(testDir, "i18n-docs.test.ts");
      copyFileSync(join(ROOT, "packages/common/test/i18n-docs.test.ts"), file);
      const env = { ...process.env };
      delete env.NODE_TEST_CONTEXT; // 残っていると、子の node --test が結果を親に送ってしまう
      const r = spawnSync(process.execPath, ["--import", "tsx", "--test", "--test-reporter=tap", "--test-name-pattern", "各パッケージのテストの script", file], {
        cwd: join(ROOT, "packages/common"), // tsx を見つけられる場所で動かす
        env,
        encoding: "utf8",
        timeout: 60_000,
      });
      return { status: r.status, output: r.stdout + r.stderr };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  it("package.json の無いディレクトリがあっても通る", () => {
    const r = check({ test: "SNPA_LANG=ja node --test" });
    assert.equal(r.status, 0, r.output);
    assert.match(r.output, /^# pass 1$/m, r.output);
  });

  it("package.json の無いディレクトリがあっても、SNPA_LANG=ja の無いテストの script は失敗にする", () => {
    const r = check({ test: "SNPA_LANG=ja node --test", "test:real": "node --test" });
    assert.notEqual(r.status, 0, r.output);
    assert.match(r.output, /sample の test:real/, r.output);
  });
});
