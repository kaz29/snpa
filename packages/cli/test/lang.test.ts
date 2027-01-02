import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const SNPA = fileURLToPath(new URL("../bin/snpa.mjs", import.meta.url));
const snpa = (args: string[], env: Record<string, string>) =>
  spawnSync(process.execPath, [SNPA, ...args], { env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env }, encoding: "utf8" });

describe("言語の指定", () => {
  it("SNPA_LANG が不正なら、どのコマンドも、直し方を両方の言語で示して止まる", () => {
    for (const args of [["--version"], ["--help"], ["start", "--check"], ["status", "/nonexistent"]]) {
      const r = snpa(args, { SNPA_LANG: "fr" });
      assert.equal(r.status, 30, `${args.join(" ")}: ${r.stderr}`);
      assert.equal(r.stdout, "");
      assert.match(r.stderr, /SNPA_LANG/);
      assert.match(r.stderr, /\bfr\b/);
      assert.match(r.stderr, /\bja\b[\s\S]*\ben\b|\ben\b[\s\S]*\bja\b/);
      assert.match(r.stderr, /[ぁ-ん]/, "日本語");
      assert.match(r.stderr, /\b(must|set|unset|use|either|or|invalid|unsupported)\b/i, "英語");
      assert.doesNotMatch(r.stderr, /^\s+at /m, "スタックトレースは出さない");
    }
  });

  it("SNPA_LANG が ja、en、空文字なら動く。ロケールがどんな値でも止めない", () => {
    for (const env of [{ SNPA_LANG: "ja" }, { SNPA_LANG: "en" }, { SNPA_LANG: "" }, { LANG: "fr_FR.UTF-8" }, { LC_ALL: "C" }] as Record<string, string>[]) {
      const r = snpa(["--version"], env);
      assert.equal(r.status, 0, `${JSON.stringify(env)}: ${r.stderr}`);
    }
  });

  it("言語が英語でも、表示はまだ変えない", () => {
    const en = snpa(["--help"], { SNPA_LANG: "en" });
    assert.equal(en.status, 0, en.stderr);
    assert.equal(en.stdout, snpa(["--help"], { SNPA_LANG: "ja" }).stdout);
    assert.match(en.stdout, /指示書を実装し/);
  });
});
