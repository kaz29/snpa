import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { DEFAULT_STACKS_DIR, listStacks, loadStack } from "../src/stack.js";

const BIN = resolve(dirname(fileURLToPath(import.meta.url)), "../bin/snpa.mjs");
const MINIMAL = "image: node:22\ntest: pnpm test\n";

function stacks(defs: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "stacks-"));
  for (const [name, yaml] of Object.entries(defs)) {
    mkdirSync(join(dir, name));
    writeFileSync(join(dir, name, "stack.yaml"), yaml);
  }
  return dir;
}
function errorsOf(dir: string, name = "a"): string {
  const r = loadStack(dir, name);
  assert.equal(r.ok, false);
  return r.ok ? "" : r.errors.join("\n");
}
const cli = (...args: string[]) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd: tmpdir(), encoding: "utf8" });
  return { code: r.status, out: r.stdout, err: r.stderr };
};

describe("loadStack", () => {
  it("同梱のスタックはすべて正しい", () => {
    const names = listStacks(DEFAULT_STACKS_DIR);
    assert.ok(names.includes("node-pnpm"));
    for (const n of names) assert.deepEqual(loadStack(DEFAULT_STACKS_DIR, n).ok, true, n);
  });

  it("省略した項目に既定値を入れる", () => {
    assert.deepEqual(loadStack(stacks({ a: MINIMAL }), "a"), {
      ok: true,
      stack: { image: "node:22", test: "pnpm test", setup: [], depDirs: [], lockfiles: [], allowHosts: [], env: {}, prompts: {}, reviewPoints: [] },
    });
  });

  for (const [name, yaml, expected] of [
    ["必須項目が無い", "image: node:22\n", /^test: /],
    ["空のファイル", "", /^\(全体\): /],
    ["知らない項目", `${MINIMAL}depDir: [node_modules]\n`, /depDir/],
    ["知らないフェーズ", `${MINIMAL}prompts: { finalize: p.md }\n`, /^prompts: .*finalize/],
    ["YAML の誤り", "image: [\n", /stack\.yaml を読めません/],
    ["depDirs が親を指す", `${MINIMAL}depDirs: ["packages/../../x"]\n`, /^depDirs\.0: /],
    ["depDirs が clone 全体", `${MINIMAL}depDirs: ["."]\n`, /^depDirs\.0: /],
    ["depDirs が絶対パス", `${MINIMAL}depDirs: ["/etc"]\n`, /^depDirs\.0: /],
    ["depDirs の末尾に *", `${MINIMAL}depDirs: ["packages/*"]\n`, /^depDirs\.0: /],
    ["depDirs に **", `${MINIMAL}depDirs: ["**/node_modules"]\n`, /^depDirs\.0: /],
    ["depDirs が .git", `${MINIMAL}depDirs: [".git/hooks"]\n`, /^depDirs\.0: /],
    ["env でトークンを渡す", `${MINIMAL}env: { CLAUDE_CODE_OAUTH_TOKEN: x }\n`, /^env\.CLAUDE_CODE_OAUTH_TOKEN: /],
    ["env で API キーを渡す", `${MINIMAL}env: { ANTHROPIC_API_KEY: x }\n`, /^env\.ANTHROPIC_API_KEY: /],
    ["env で出口を変える", `${MINIMAL}env: { https_proxy: x }\n`, /^env\.https_proxy: /],
    ...["https://a.example", "a.example:443", "*.a.example", "localhost", "10.0.0.1", "0x7f.1", "[::1]", "a..example", "a.example."].map(
      (h) => [`allowHosts が ${h}`, `${MINIMAL}allowHosts: ["${h}"]\n`, /^allowHosts\.0: /] as const,
    ),
    ["参照先のファイルが無い", `${MINIMAL}prompts: { review: r.md }\nconventions: c.md\n`, /prompts\.review: ファイルがありません.*\nconventions: ファイルがありません/],
  ] as const) {
    it(`不正: ${name}`, () => assert.match(errorsOf(stacks({ a: yaml })), expected));
  }

  it("ディレクトリの外のファイルを、シンボリックリンクでも参照させない", () => {
    const dir = stacks({ a: `${MINIMAL}conventions: c.md\n` });
    writeFileSync(join(dir, "outside.md"), "x");
    symlinkSync(join(dir, "outside.md"), join(dir, "a", "c.md"));
    assert.match(errorsOf(dir), /外を指しています/);
  });

  it("スタック名で stacks の外を指せない", () => {
    const dir = stacks({ a: MINIMAL });
    for (const name of ["../a", "..", "", "a/b", "/a"]) assert.match(errorsOf(join(dir, "a"), name), /スタック名が不正/);
  });
});

describe("snpa stacks（実プロセス）", () => {
  const mixed = stacks({ good: MINIMAL, bad: "image: x\n" });

  it("list: どこから起動しても同梱のスタックを表示する", () => {
    const r = cli("stacks", "list");
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /^node-pnpm\tnode:22/m);
  });

  it("list: 不正な定義も表示する", () => {
    const r = cli("stacks", "list", "--stacks-dir", mixed);
    assert.equal(r.code, 0);
    assert.match(r.out, /^bad\t（不正/m);
    assert.match(r.out, /^good\tnode:22$/m);
  });

  it("validate: 1 つでも不正なら 30。名前を指定すればそれだけを見る", () => {
    const all = cli("stacks", "validate", "--stacks-dir", mixed);
    assert.equal(all.code, 30);
    assert.match(all.out, /^OK good$/m);
    assert.match(all.err, /NG bad\n- test: /);
    assert.equal(cli("stacks", "validate", "good", "--stacks-dir", mixed).code, 0);
    assert.equal(cli("stacks", "validate", "none", "--stacks-dir", mixed).code, 30);
  });

  it("validate: 定義が無ければ成功にしない", () => {
    assert.equal(cli("stacks", "validate", "--stacks-dir", stacks()).code, 30);
    assert.equal(cli("stacks", "validate", "--stacks-dir", join(mixed, "none")).code, 30);
  });

  it("clean は --stacks-dir を受け取って無視する（sandbox.cli に書くと、run と同じく付くため）", () => {
    const r = cli("--stacks-dir", "x", "clean", "--output-dir", join(stacks(), "none"));
    assert.equal(r.code, 30);
    assert.match(r.err, /outputDir がありません/); // 引数の検査は通っている
    assert.doesNotMatch(r.err, /usage:/);
  });

  it("使い方の誤りは usage を表示して 30", () => {
    for (const args of [["stacks"], ["stacks", "list", "x"], ["stacks", "validate", "a", "b"], ["run", "--stacks-dir", "x"], ["clean"], ["clean", "x", "--output-dir", "x"], ["stacks", "list", "--output-dir", "x"], ["doctor", "x"], ["stacks", "list", "--stack", "x"]]) {
      const r = cli(...args);
      assert.equal(r.code, 30, args.join(" "));
      assert.match(r.err, /usage:/);
    }
  });
});
