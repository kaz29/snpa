import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { readStatus } from "@snpa/common";
import { main } from "../src/cli.js";
import { containerFlow } from "../src/container-flow.js";
import { diagnose } from "../src/doctor.js";
import { RunFailure } from "../src/flow.js";
import { prepareRun } from "../src/prepare.js";
import { executeRun } from "../src/run.js";
import { loadStack, resolveStack } from "../src/stack.js";
import { clone, commitAll, sh } from "./container-helpers.js";
import { assertNoTokenCommit, HOST, registry, TOKEN, TOKEN_ENV } from "./registry-helpers.js";

const MINIMAL = { image: "alpine:3.22", test: "true" };

/** name が a のスタックを置いた場所を作る。JSON は YAML としても読める */
function stacks(def: Record<string, unknown>, name = "a") {
  const dir = mkdtempSync(join(tmpdir(), "stacks-"));
  mkdirSync(join(dir, name));
  writeFileSync(join(dir, name, "stack.yaml"), JSON.stringify({ ...def }));
  return dir;
}
const load = (registries: unknown, over: Record<string, unknown> = {}) => loadStack(stacks({ ...MINIMAL, ...over, registries }), "a");
function errorsOf(registries: unknown): string {
  const r = load(registries);
  assert.equal(r.ok, false, `エラーになるはず: ${JSON.stringify(registries)}`);
  return r.ok ? "" : r.errors.join("\n");
}
const registriesOf = (r: ReturnType<typeof loadStack>) => {
  assert.equal(r.ok, true, r.ok ? "" : r.errors.join("\n"));
  return (r as unknown as { stack: { registries: unknown[] } }).stack.registries;
};

describe("stack.yaml の registries", () => {
  it("scope、host、tokenEnv を書ける。省略もできる", () => {
    assert.deepEqual(registriesOf(load([registry()])), [registry()]);
    assert.equal(loadStack(stacks(MINIMAL), "a").ok, true);
  });

  it("scope、host、tokenEnv は、どれも省略できない", () => {
    for (const key of ["scope", "host", "tokenEnv"]) {
      assert.match(errorsOf([registry({ [key]: undefined })]), new RegExp(`^registries\\.0\\.${key}: `, "m"), key);
    }
  });

  it("トークンの値は書けない。エラーの文に、書かれた値を出さない", () => {
    const value = "writtensecret123";
    for (const bad of [registry({ token: value }), registry({ tokenEnv: `\${${value}}` }), registry({ tokenEnv: `${value}==` })]) {
      const errors = errorsOf([bad]);
      assert.match(errors, /^registries\.0/m);
      assert.doesNotMatch(errors, new RegExp(value));
    }
  });

  it("Claude と GitHub の認証情報は、レジストリのトークンとして渡せない", () => {
    for (const tokenEnv of ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "GITHUB_TOKEN"]) {
      assert.match(errorsOf([registry({ tokenEnv })]), /^registries\.0\.tokenEnv: /m, tokenEnv);
    }
  });

  it("スコープの無い指定や、形の違うスコープは使えない", () => {
    for (const scope of ["", "my-org", "@", "@my-org/pkg", "*", "@my org"]) {
      assert.match(errorsOf([registry({ scope })]), /^registries\.0\.scope: /m, scope);
    }
  });

  it("host には、allowHosts と同じ制限がある", () => {
    for (const host of [`https://${HOST}`, `${HOST}:443`, `${HOST}/npm`, "localhost", "10.0.0.1", "192.168.1.2", "[::1]", "*.example.com", "registry"]) {
      assert.match(errorsOf([registry({ host })]), /^registries\.0\.host: /m, host);
    }
  });

  it("同じ scope を 2 回書くと、エラーになる", () => {
    assert.match(errorsOf([registry(), registry({ host: "npm.example.com" })]), /@my-org/);
    assert.match(errorsOf([registry(), registry()]), /@my-org/);
  });

  it("同じ host で tokenEnv が違えば、host、scope、tokenEnv の名前を示してエラーにする。host の大文字と小文字は区別しない", () => {
    for (const host of [HOST, HOST.toUpperCase()]) {
      const errors = errorsOf([registry(), registry({ scope: "@other-org", host, tokenEnv: "OTHER_PAT" })]);
      for (const expected of [HOST, "@other-org", TOKEN_ENV, "OTHER_PAT"]) assert.ok(errors.toLowerCase().includes(expected.toLowerCase()), `${expected}: ${errors}`);
    }
  });

  it("同じ host で tokenEnv も同じなら、複数の scope を書ける。host が違えば、tokenEnv は違ってよい", () => {
    assert.equal(registriesOf(load([registry(), registry({ scope: "@other-org" })])).length, 2);
    assert.equal(registriesOf(load([registry(), registry({ scope: "@other-org", host: "npm.example.com", tokenEnv: "OTHER_PAT" })])).length, 2);
  });

  it("allowHosts に同じ宛先を書いても、エラーにしない", () => {
    assert.equal(load([registry()], { allowHosts: [HOST] }).ok, true);
  });

  it("extends: 継承した registries は allowHosts を置き換えても残り、継承後の定義で調べる", () => {
    assert.equal(registriesOf(loadStack(stacks({ extends: "node-pnpm", registries: [registry()], allowHosts: [] }), "a")).length, 1);
    const source = { name: "a", dir: "/nonexistent", origin: "user" as const, overrides: false, base: { name: "b", dir: "/nonexistent" } };
    const base = { ...MINIMAL, registries: [registry()], allowHosts: ["registry.npmjs.org"] };
    assert.deepEqual(registriesOf(resolveStack(source, { allowHosts: [] }, base)), [registry()]);
    const bad = resolveStack(source, {}, { ...MINIMAL, registries: [registry(), registry({ scope: "@other-org", tokenEnv: "OTHER_PAT" })] });
    assert.equal(bad.ok, false);
  });

  it("stacks show は registries を表示し、トークンの値は出さない", async (t) => {
    process.env[TOKEN_ENV] = TOKEN;
    let output = "";
    for (const m of ["log", "error"] as const) t.mock.method(console, m, (s: string) => void (output += `${s}\n`));
    assert.equal(await main(["stacks", "show", "a", "--stacks-dir", stacks({ ...MINIMAL, registries: [registry()] })]), 0, output);
    for (const expected of ["registries", "@my-org", HOST, TOKEN_ENV]) assert.ok(output.includes(expected), expected);
    assert.ok(!output.includes(TOKEN));
  });
});

describe("doctor: レジストリのトークン", () => {
  const run = async (value: string | undefined) => {
    const checks = await diagnose({
      stacksDir: stacks({ ...MINIMAL, registries: [registry()] }), stack: "a",
      env: { PATH: process.env.PATH, CLAUDE_CODE_OAUTH_TOKEN: "dummy-token-for-test", [TOKEN_ENV]: value },
      fetch: (async () => assert.fail("レジストリには問い合わせない")) as typeof fetch,
    });
    assert.ok(!JSON.stringify(checks).includes(TOKEN));
    return checks.filter((c) => `${c.name} ${c.detail}`.includes(TOKEN_ENV));
  };

  it("未設定か空なら、変数名を示して NG にする", async () => {
    for (const value of [undefined, ""]) assert.ok((await run(value)).some((c) => c.level === "ng"), JSON.stringify(value));
  });

  it("設定されていれば OK にし、有効かは確かめていないことを示す", async () => {
    const checks = await run(TOKEN);
    assert.ok(checks.every((c) => c.level !== "ng"), JSON.stringify(checks));
    assert.ok(checks.some((c) => c.level === "ok" && /確かめていま?せん|確かめていない/.test(c.detail)), JSON.stringify(checks));
  });
});

/** 指示書をコミットした clone と、registries を持つスタックで、containerFlow を動かす。コンテナは用意しない */
function flowRun(registries = [registry()]) {
  const c = clone();
  writeFileSync(join(c.workdir, "spec.md"), "仕様");
  commitAll(c.workdir);
  c.req.stack = "a";
  let containers = 0;
  const flow = containerFlow({
    stacksDir: stacks({ ...MINIMAL, registries }), onLine: () => {},
    prepareImage: async () => {
      containers++;
      throw new RunFailure("STOP", "ここで止める", false);
    },
  });
  return {
    ...c,
    run: () => executeRun(c.req, { flow }),
    status: () => readStatus(c.req.outputDir)!,
    events: () => readFileSync(join(c.req.outputDir, "events.jsonl"), "utf8"),
    containers: () => containers,
    stashes: () => sh("git", ["stash", "list"], c.workdir),
    changes: () => sh("git", ["status", "--porcelain"], c.workdir),
  };
}

describe("run の前のトークンの確認", () => {
  after(() => void delete process.env[TOKEN_ENV]);

  it("未設定か空なら、変数名を示して、コンテナを用意せずに止める", async () => {
    for (const value of [undefined, ""]) {
      if (value === undefined) delete process.env[TOKEN_ENV];
      else process.env[TOKEN_ENV] = value;
      const s = flowRun();
      assert.equal(await s.run(), 30, JSON.stringify(s.status().error));
      assert.match(s.status().error!.message, new RegExp(TOKEN_ENV));
      assert.equal(s.status().error!.retryable, false);
      assert.equal(s.containers(), 0);
    }
  });

  it("2 つ目の registries の変数が無くても、その名前を示して止める", async () => {
    process.env[TOKEN_ENV] = TOKEN;
    delete process.env.SECOND_PAT;
    const s = flowRun([registry(), registry({ scope: "@second", host: "npm.example.com", tokenEnv: "SECOND_PAT" })]);
    assert.equal(await s.run(), 30);
    assert.match(s.status().error!.message, /SECOND_PAT/);
    assert.equal(s.containers(), 0);
  });
});

describe("トークンを含む書きかけ（run の始め）", () => {
  before(() => void (process.env[TOKEN_ENV] = TOKEN));
  after(() => void delete process.env[TOKEN_ENV]);

  const leftovers: [string, (dir: string) => void][] = [
    ["新しいファイルの中身", (dir) => writeFileSync(join(dir, ".npmrc"), `//${HOST}/:_authToken=${TOKEN}\n`)],
    ["コミット済みのファイルへの追記", (dir) => writeFileSync(join(dir, "spec.md"), `仕様\n${TOKEN}\n`)],
    ["バイナリのファイル", (dir) => writeFileSync(join(dir, "blob.bin"), Buffer.concat([Buffer.from([0, 1, 255]), Buffer.from(TOKEN), Buffer.from([0])]))],
    ["ファイル名", (dir) => writeFileSync(join(dir, `note-${TOKEN}.txt`), "x")],
    ["ディレクトリ名", (dir) => (mkdirSync(join(dir, TOKEN)), writeFileSync(join(dir, TOKEN, "a"), "x"))],
  ];
  for (const [what, write] of leftovers) {
    it(`${what}にトークンがあれば、stash に退避せず、変更をすべて捨てる`, async () => {
      const s = flowRun();
      write(s.workdir);
      writeFileSync(join(s.workdir, "other.txt"), "ほかの書きかけ");
      await s.run();
      assert.equal(s.stashes(), "");
      assert.equal(s.changes(), "");
      assert.equal(existsSync(join(s.workdir, "other.txt")), false);
      assert.equal(readFileSync(join(s.workdir, "spec.md"), "utf8"), "仕様");
      assertNoTokenCommit(s.workdir);
      assert.ok(!JSON.stringify(s.status()).includes(TOKEN));
      assert.ok(!s.events().includes(TOKEN));
    });
  }

  it("トークンが無い書きかけは、今までどおり stash に退避する", async () => {
    const s = flowRun();
    writeFileSync(join(s.workdir, "other.txt"), "書きかけ");
    await s.run();
    assert.match(s.stashes(), /書きかけ/);
    assert.equal(s.changes(), "");
  });
});

describe("run --spec のトークン", () => {
  before(() => void (process.env[TOKEN_ENV] = TOKEN));
  after(() => void delete process.env[TOKEN_ENV]);

  function human() {
    const root = mkdtempSync(join(tmpdir(), "spec-"));
    const origin = join(root, "origin.git");
    const repo = join(root, "human");
    sh("git", ["init", "-q", "--bare", "-b", "main", origin]);
    sh("git", ["init", "-q", "-b", "main", repo]);
    writeFileSync(join(repo, "README.md"), "x");
    sh("git", ["add", "."], repo);
    sh("git", ["commit", "-qm", "init"], repo);
    sh("git", ["remote", "add", "origin", origin], repo);
    sh("git", ["push", "-q", "origin", "main"], repo);
    const spec = join(repo, "docs/spec.md");
    mkdirSync(dirname(spec), { recursive: true });
    writeFileSync(spec, "# 仕様\n");
    const options = {
      source: { spec }, stack: "a", stacksDir: stacks({ ...MINIMAL, registries: [registry()] }), maxLoops: 3,
      github: "o/r", name: "private-deps", runsRoot: join(root, "runs"), signal: new AbortController().signal,
    };
    return (env: NodeJS.ProcessEnv = process.env) => prepareRun({ ...options, env });
  }

  it("トークンの環境変数が無ければ、変数名を示して始めない", async () => {
    const { [TOKEN_ENV]: _, ...env } = process.env;
    for (const e of [env, { ...env, [TOKEN_ENV]: "" }]) {
      await assert.rejects(human()(e), (err: Error) => err.message.includes(TOKEN_ENV));
    }
  });

  it("前回の書きかけにトークンがあれば、stash に退避せず、捨てて続ける", async () => {
    const prepare = human();
    const { req } = await prepare();
    writeFileSync(join(req.workdir, ".npmrc"), `//${HOST}/:_authToken=${TOKEN}\n`);
    await prepare();
    assert.equal(sh("git", ["stash", "list"], req.workdir), "");
    assert.equal(sh("git", ["status", "--porcelain"], req.workdir), "");
    assertNoTokenCommit(req.workdir);
  });
});
