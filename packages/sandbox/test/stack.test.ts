import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BUNDLED_STACKS_DIR, listStacks, loadStack, originLabel } from "../src/stack.js";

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
/** 実際の ~/.snpa/stacks に左右されないようにする */
const cliIn = (home: string, ...args: string[]) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd: tmpdir(), encoding: "utf8", env: { ...process.env, HOME: home } });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
const EMPTY_HOME = mkdtempSync(join(tmpdir(), "home-"));
const cli = (...args: string[]) => cliIn(EMPTY_HOME, ...args);

describe("loadStack", () => {
  it("同梱のスタックはすべて正しい", () => {
    const sources = listStacks(BUNDLED_STACKS_DIR);
    assert.ok(sources.some((s) => s.name === "node-pnpm"));
    for (const s of sources) {
      assert.equal(originLabel(s), "同梱", "同梱の置き場を指定しても、上書きとは扱わない");
      assert.equal(loadStack(BUNDLED_STACKS_DIR, s.name).ok, true, s.name);
    }
  });

  it("省略した項目に既定値を入れる", () => {
    const dir = stacks({ a: MINIMAL });
    assert.deepEqual(loadStack(dir, "a"), {
      ok: true,
      source: { name: "a", dir: join(dir, "a"), origin: "user", overrides: false },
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

describe("利用者の置き場と同梱", () => {
  const find = (dir: string, name: string) => listStacks(dir).find((s) => s.name === name);

  it("利用者だけにあるもの、同梱だけにあるものの、どちらも使える", () => {
    const dir = stacks({ a: MINIMAL });
    assert.equal(find(dir, "a")!.origin, "user");
    const r = loadStack(dir, "node-pnpm");
    assert.deepEqual([r.ok, r.source], [true, { name: "node-pnpm", dir: join(BUNDLED_STACKS_DIR, "node-pnpm"), origin: "bundled", overrides: false }]);
  });

  it("同名なら利用者のものを使い、参照するファイルもそこから読む", () => {
    const dir = stacks({ "node-pnpm": `${MINIMAL}conventions: mine.md\n` });
    assert.match(errorsOf(dir, "node-pnpm"), /conventions: ファイルがありません/);
    writeFileSync(join(dir, "node-pnpm", "mine.md"), "x");
    const r = loadStack(dir, "node-pnpm");
    assert.deepEqual([r.ok, r.source], [true, { name: "node-pnpm", dir: join(dir, "node-pnpm"), origin: "user", overrides: true }]);
    assert.equal(listStacks(dir).filter((s) => s.name === "node-pnpm").length, 1);
  });

  it("利用者側の同名が使えなければ、同梱に切り替えずエラーにする", () => {
    assert.match(errorsOf(stacks({ "node-pnpm": "image: x\n" }), "node-pnpm"), /^test: /);
    const empty = stacks();
    mkdirSync(join(empty, "node-pnpm"));
    assert.match(errorsOf(empty, "node-pnpm"), /stack\.yaml を読めません/);
    const broken = stacks();
    symlinkSync(join(broken, "none"), join(broken, "node-pnpm"));
    assert.match(errorsOf(broken, "node-pnpm"), /stack\.yaml を読めません/);
  });

  it("どちらにも無ければ、探した場所を示す", () => {
    const dir = stacks();
    const message = errorsOf(dir, "none");
    assert.ok(message.includes(dir) && message.includes(BUNDLED_STACKS_DIR), message);
  });

  it("指定した置き場が無ければ、同梱にある名前でもエラーにする", () => {
    assert.match(errorsOf(join(stacks(), "none"), "node-pnpm"), /スタック定義の場所を読めません/);
    assert.match(errorsOf("", "node-pnpm"), /スタック定義の場所を読めません/); // 未設定の変数を渡したとき
  });
});

describe("snpa stacks（実プロセス）", () => {
  const mixed = stacks({ good: MINIMAL, bad: "image: x\n" });

  it("list: どこから起動しても同梱のスタックを表示する", () => {
    const r = cli("stacks", "list");
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /^node-pnpm\tnode:22\S*\t同梱$/m);
  });

  it("list: 指定が無ければ ~/.snpa/stacks も見て、出所を表示する", () => {
    const home = mkdtempSync(join(tmpdir(), "home-"));
    mkdirSync(join(home, ".snpa"));
    symlinkSync(stacks({ mine: MINIMAL, "node-pnpm": MINIMAL }), join(home, ".snpa", "stacks"));
    const r = cliIn(home, "stacks", "list");
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /^mine\tnode:22\t利用者$/m);
    assert.match(r.out, /^node-pnpm\tnode:22\t利用者（同梱を上書き）$/m);
  });

  it("list: 不正な定義も表示する", () => {
    const r = cli("stacks", "list", "--stacks-dir", mixed);
    assert.equal(r.code, 0);
    assert.match(r.out, /^bad\t（不正/m);
    assert.match(r.out, /^good\tnode:22\t利用者$/m);
  });

  it("validate: 1 つでも不正なら 30。名前を指定すればそれだけを見る", () => {
    const all = cli("stacks", "validate", "--stacks-dir", mixed);
    assert.equal(all.code, 30);
    assert.match(all.out, /^OK good\t利用者$/m);
    assert.match(all.out, /^OK node-pnpm\t同梱$/m);
    assert.match(all.err, /NG bad\n利用者 .*\n- test: /);
    assert.equal(cli("stacks", "validate", "good", "--stacks-dir", mixed).code, 0);
    assert.equal(cli("stacks", "validate", "none", "--stacks-dir", mixed).code, 30);
  });

  it("指定した置き場が無ければ 30", () => {
    for (const c of ["list", "validate"]) {
      const r = cli("stacks", c, "--stacks-dir", join(mixed, "none"));
      assert.equal(r.code, 30);
      assert.match(r.err, /スタック定義の場所を読めません/);
    }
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
