import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { selectAuth } from "../src/auth.js";
import { diagnose, isShim, type Check } from "../src/doctor.js";
import { BUNDLED_STACKS_DIR } from "../src/stack.js";

const BIN = resolve(dirname(fileURLToPath(import.meta.url)), "../bin/snpa.mjs");
const KEY = "sk-ant-test-0123456789abcdef";
const find = (checks: Check[], name: string) => checks.find((c) => c.name === name)!;
const respond = (status: number) => (async () => new Response("{}", { status })) as typeof fetch;
const apiKey = async (key: string | undefined, f: typeof fetch) =>
  find(await diagnose({ stacksDir: BUNDLED_STACKS_DIR, env: { ANTHROPIC_API_KEY: key }, fetch: f }), "Claude の認証");

describe("doctor", () => {
  it("API キー: 無い・無効なら NG、確かめられなければ注意。キーは表示しない", async () => {
    const down = (async () => { throw new Error("offline"); }) as typeof fetch;
    const never = (async () => assert.fail("送らない")) as typeof fetch;
    for (const [key, f, level] of [
      [undefined, never, "ng"], [`${KEY}\n`, never, "ng"], [KEY, respond(401), "ng"],
      [KEY, respond(529), "warn"], [KEY, down, "warn"], [KEY, respond(200), "ok"],
    ] as const) {
      const c = await apiKey(key, f);
      assert.equal(c.level, level, c.detail);
      assert.doesNotMatch(c.detail, /sk-ant/);
    }
  });

  it("サブスクリプションのトークンを優先し、どこにも送らない。両方あれば、使わないほうも知らせる", async () => {
    const never = (async () => assert.fail("送らない")) as typeof fetch;
    const token = "sk-ant-token-0123456789";
    for (const [env, detail] of [
      [{ CLAUDE_CODE_OAUTH_TOKEN: token }, /サブスクリプション.*1 年）$/],
      [{ CLAUDE_CODE_OAUTH_TOKEN: token, ANTHROPIC_API_KEY: KEY }, /ANTHROPIC_API_KEY もありますが、使いません$/],
    ] as const) {
      const c = find(await diagnose({ stacksDir: BUNDLED_STACKS_DIR, env, fetch: never }), "Claude の認証");
      assert.equal(c.level, "ok");
      assert.match(c.detail, detail);
      assert.doesNotMatch(c.detail, /sk-ant/);
    }
    assert.equal(selectAuth({ CLAUDE_CODE_OAUTH_TOKEN: "", ANTHROPIC_API_KEY: KEY }), "ANTHROPIC_API_KEY", "空文字は無いものとして扱う");
  });

  it("GitHub のトークンが無ければ NG。値は表示しない", async () => {
    const check = async (env: NodeJS.ProcessEnv) => find(await diagnose({ stacksDir: BUNDLED_STACKS_DIR, env }), "GitHub の認証");
    assert.equal((await check({})).level, "ng");
    assert.equal((await check({ GITHUB_TOKEN: "" })).level, "ng", "空文字は無いものとして扱う");
    const c = await check({ GITHUB_TOKEN: "dummy-token" });
    assert.equal(c.level, "ok");
    assert.doesNotMatch(c.detail, /dummy-token/);
  });

  it("git の名前が無ければ、NG ではなく注意にする", async () => {
    const check = async (env: NodeJS.ProcessEnv) =>
      find(await diagnose({ stacksDir: BUNDLED_STACKS_DIR, env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", ...env } }), "git の名前");
    const ident = { GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
    assert.deepEqual(await check(ident), { level: "ok", name: "git の名前", detail: "t <t@example.com>" });
    const missing = await check({ GIT_COMMITTER_NAME: "t", GIT_DIR: "/nonexistent" }); // このリポジトリの設定も読ませない
    assert.equal(missing.level, "warn");
    assert.match(missing.detail, /user\.email/);
  });

  it("スタック: 不正な定義や無い名前は NG", async () => {
    const dir = mkdtempSync(join(tmpdir(), "doctor-"));
    const run = async (stack?: string) => (await diagnose({ stacksDir: dir, stack, env: {} })).filter((c) => c.name.startsWith("スタック"));
    assert.ok((await run()).every((c) => c.level !== "ng" && c.detail.startsWith("同梱: ")), "同梱だけ");
    assert.deepEqual((await diagnose({ stacksDir: join(dir, "none"), env: {} })).filter((c) => c.name === "スタック").map((c) => c.level), ["ng"], "置き場が無い");
    for (const [n, yaml] of [["good", "image: snpa-no-such-image\ntest: x\n"], ["bad", "image: x\n"], ["db", "image: x\ntest: x\nservices: { mysql: { image: snpa-no-such-db, ready: x } }\n"]] as const) {
      mkdirSync(join(dir, n));
      writeFileSync(join(dir, n, "stack.yaml"), yaml);
    }
    const mine = (await run()).filter((c) => !c.detail.startsWith("同梱: "));
    assert.deepEqual(mine.map((c) => [c.name, c.level === "ng"]), [["スタック bad", true], ["スタック db", false], ["スタック good", false]]);
    assert.match((await run("db"))[0]!.detail, /snpa-no-such-db/, "サービスのイメージも確かめる");
    const good = await run("good");
    assert.equal(good.length, 1);
    assert.match(good[0]!.detail, /^利用者: /);
    assert.equal((await run("none"))[0]!.level, "ng");
  });

  it("shim を、同じ引数の node が親かどうかで見分ける", () => {
    const self = "/v/tools/node/bin/node /x/snpa.mjs doctor";
    const argv0 = "/v/tools/node/bin/node";
    for (const [parent, expected] of [
      ["node /x/snpa.mjs doctor", true],
      ["/Users/a b/.volta/bin/node /x/snpa.mjs doctor", true],
      ["-zsh", false],
      ["/bin/zsh -c node /x/snpa.mjs doctor", false],
      ["/bin/sh -ec /x/node /x/snpa.mjs doctor", false],
      ["/x/node orchestrator.ts config.json", false],
    ] as const) assert.equal(isShim(parent, self, argv0), expected, parent);
  });

  it("実プロセス: NG があれば 30 で終わり、直し方を表示する", () => {
    const { ANTHROPIC_API_KEY: _, CLAUDE_CODE_OAUTH_TOKEN: __, ...env } = process.env;
    const r = spawnSync(process.execPath, [BIN, "doctor", "--stack", "node-pnpm"], { env, encoding: "utf8" });
    assert.equal(r.status, 30, r.stderr);
    assert.match(r.stdout, /^NG   Claude の認証: CLAUDE_CODE_OAUTH_TOKEN.*ANTHROPIC_API_KEY/m);
    assert.match(r.stdout, /^OK   git: /m);
    assert.match(r.stdout, /NG が \d+ 件あります/);
  });
});
