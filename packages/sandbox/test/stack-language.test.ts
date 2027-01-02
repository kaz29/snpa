import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BUNDLED_STACKS_DIR, listStacks, loadStack } from "../src/stack.js";

/* `snpa stacks show` で、日本語を読めない人も同梱のスタックを読める */

const BIN = fileURLToPath(new URL("../bin/snpa.mjs", import.meta.url));
const JAPANESE = /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}\u3000-\u303F\uFF00-\uFFEF]/u;
const japaneseLines = (text: string) => text.split("\n").filter((l) => JAPANESE.test(l));
const cli = (...args: string[]) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd: tmpdir(), encoding: "utf8", env: { ...process.env, HOME: mkdtempSync(join(tmpdir(), "home-")) } });
  return { code: r.status, out: r.stdout, all: r.stdout + r.stderr };
};
const LOCKFILES: Record<string, string> = { "node-npm": "package-lock.json", "node-pnpm": "pnpm-lock.yaml", "php-composer": "composer.lock" };

describe("同梱のスタックの言語", () => {
  it("同梱のスタックは node-npm、node-pnpm、php-composer", () => {
    assert.deepEqual(listStacks(BUNDLED_STACKS_DIR).map((s) => s.name), Object.keys(LOCKFILES));
  });

  for (const [name, lockfile] of Object.entries(LOCKFILES)) {
    const dir = join(BUNDLED_STACKS_DIR, name);

    it(`${name}: 置いてあるファイルに日本語が無い`, () => {
      for (const file of readdirSync(dir, { recursive: true, encoding: "utf8" })) {
        assert.deepEqual(japaneseLines(readFileSync(join(dir, file), "utf8")), [], file);
      }
    });

    it(`${name}: 規約は、既存の書き方、依存の追加、テストを弱めないことの 3 つ`, () => {
      const rules = readFileSync(join(dir, "conventions.md"), "utf8").split("\n").filter((l) => l.startsWith("- "));
      assert.equal(rules.length, 3, rules.join("\n"));
      assert.match(rules[0]!, /existing/i);
      assert.match(rules[0]!, /director/i);
      assert.ok(rules[1]!.includes(`\`${lockfile}\``), rules[1]);
      assert.match(rules[1]!, /spec|instruction/i);
      assert.match(rules[1]!, /commit/i);
      assert.match(rules[2]!, /test/i);
      assert.match(rules[2]!, /delet|remov/i);
      assert.match(rules[2]!, /disabl|skip/i);
    });

    it(`${name}: レビューの観点は、セキュリティとテストの網羅性の 2 つ`, () => {
      const loaded = loadStack(undefined, name);
      assert.ok(loaded.ok);
      const [security = "", coverage = "", ...rest] = loaded.stack.reviewPoints;
      assert.deepEqual(rest, []);
      assert.match(security, /security[^]*input[^]*(secret|credential)/i);
      assert.match(coverage, /test/i);
      assert.match(coverage, /error|failure|invalid|abnormal|negative/i);
      assert.match(coverage, /boundar|edge/i);
    });

    it(`${name}: stacks show の定義に日本語が無く、stacks validate が通る`, () => {
      const show = cli("stacks", "show", name);
      assert.equal(show.code, 0, show.all);
      // 出所のコメント（snpa 自身の表示）は対象外なので、コメントを除いて確かめる
      assert.deepEqual(japaneseLines(show.out.replace(/(^|\s)#.*$/gm, "")), []);
      const validate = cli("stacks", "validate", name);
      assert.equal(validate.code, 0, validate.all);
    });
  }
});
