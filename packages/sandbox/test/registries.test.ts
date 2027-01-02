import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { z } from "zod";
import { readStatus } from "@snpa/common";
import { main } from "../src/cli.js";
import { askClaude } from "../src/claude.js";
import { containerFlow } from "../src/container-flow.js";
import { LineSplitter, MAX_LINE } from "../src/docker.js";
import { diagnose } from "../src/doctor.js";
import { RunFailure, type FlowContext } from "../src/flow.js";
import { ImplLoop, type ImplLoopOptions } from "../src/impl-loop.js";
import { prepareRun } from "../src/prepare.js";
import { createRedactor, hideSecrets } from "../src/redact.js";
import { preloadScript, registryAuthHint } from "../src/registries.js";
import { executeRun } from "../src/run.js";
import { loadStack, resolveStack } from "../src/stack.js";
import { clone, commitAll, sh } from "./container-helpers.js";
import { assertNoTokenCommit, HOST, registry, TOKEN, TOKEN_ENV } from "./registry-helpers.js";

const MINIMAL = { image: "alpine:3.22", test: "true" };
/** gh auth token が返す値の形 */
const GH_OAUTH = "gho_0123456789abcdefghij0123456789abcdef";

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
    for (const tokenEnv of ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "GITHUB_TOKEN", "GH_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "COPILOT_GITHUB_TOKEN"]) {
      assert.match(errorsOf([registry({ tokenEnv })]), /^registries\.0\.tokenEnv: /m, tokenEnv);
    }
  });

  it("npm のトークンの値を tokenEnv に書くと断り、値を出さない。npm_config_… のような名前は使える", () => {
    const value = `npm_${"a1B2c3".repeat(6)}`;
    const errors = errorsOf([registry({ tokenEnv: value })]);
    assert.match(errors, /^registries\.0\.tokenEnv: /m);
    assert.ok(!errors.includes(value));
    for (const tokenEnv of ["npm_config_token", "npm_config_registry_auth_token_for_private"]) {
      assert.equal(load([registry({ tokenEnv })]).ok, true, tokenEnv);
    }
  });

  it("英数字だけのトークンの値を tokenEnv に書くと断り、値を出さない。同じ host で tokenEnv が違うときも同じ", () => {
    const values = [TOKEN, "0123456789abcdef0123456789abcdef01234567", `my_${TOKEN}`];
    for (const value of values) {
      for (const list of [[registry({ tokenEnv: value })], [registry(), registry({ scope: "@other-org", tokenEnv: value })], [registry({ tokenEnv: value }), registry({ scope: "@other-org" })]]) {
        const errors = errorsOf(list);
        assert.match(errors, /^registries\.\d\.tokenEnv: /m);
        assert.ok(!errors.includes(value), errors);
      }
    }
    for (const tokenEnv of ["MY_NPM_TOKEN", "NPM_TOKEN_2", "COMPANY_REGISTRY_READ_ONLY_TOKEN_2027", "myCompanyRegistryToken"]) {
      assert.equal(load([registry({ tokenEnv })]).ok, true, tokenEnv);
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
  const run = async (value: string | undefined, more: Record<string, string> = {}) => {
    const checks = await diagnose({
      stacksDir: stacks({ ...MINIMAL, registries: [registry()] }), stack: "a",
      env: { PATH: process.env.PATH, CLAUDE_CODE_OAUTH_TOKEN: "dummy-token-for-test", [TOKEN_ENV]: value, ...more },
      fetch: (async () => assert.fail("レジストリには問い合わせない")) as typeof fetch,
    });
    assert.ok(!JSON.stringify(checks).includes(TOKEN));
    return checks.filter((c) => `${c.name} ${c.detail}`.includes(TOKEN_ENV));
  };

  it("未設定か空なら、変数名を示して NG にする", async () => {
    for (const value of [undefined, ""]) assert.ok((await run(value)).some((c) => c.level === "ng"), JSON.stringify(value));
  });

  it("短すぎる値は、変数名を示して NG にする", async () => {
    assert.ok((await run("x".repeat(15))).some((c) => c.level === "ng" && /短/.test(c.detail)));
    assert.ok((await run("x".repeat(16))).every((c) => c.level !== "ng"));
  });

  it("Claude や GitHub の認証情報と同じ値なら、両方の変数名を示して NG にする。値は出さない", async () => {
    for (const name of ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "GITHUB_TOKEN", "GH_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "COPILOT_GITHUB_TOKEN"]) {
      for (const value of [TOKEN, `${TOKEN}\n`]) {
        const checks = await run(TOKEN, { [name]: value });
        assert.ok(checks.some((c) => c.level === "ng" && c.detail.includes(name)), `${name}: ${JSON.stringify(checks)}`);
      }
    }
    assert.ok((await run(TOKEN, { GITHUB_TOKEN: `${TOKEN}x`, GH_TOKEN: "" })).every((c) => c.level !== "ng"));
  });

  it("gh auth token の値（gho_）なら、変数名を示して NG にする。値は出さない", async () => {
    const checks = await run(GH_OAUTH);
    assert.ok(checks.some((c) => c.level === "ng" && c.detail.includes(TOKEN_ENV) && c.detail.includes("gh auth token")), JSON.stringify(checks));
    assert.ok(!JSON.stringify(checks).includes(GH_OAUTH));
  });

  it("設定されていれば OK にし、有効かは確かめていないことを示す", async () => {
    const checks = await run(TOKEN);
    assert.ok(checks.every((c) => c.level !== "ng"), JSON.stringify(checks));
    assert.ok(checks.some((c) => c.level === "ok" && /確かめていま?せん|確かめていない/.test(c.detail)), JSON.stringify(checks));
  });
});

describe("doctor: スタックの env の値", () => {
  const run = async (def: Record<string, unknown>, env: Record<string, string>) => {
    const checks = await diagnose({
      stacksDir: stacks({ ...MINIMAL, ...def }), stack: "a", env: { PATH: process.env.PATH, CLAUDE_CODE_OAUTH_TOKEN: "dummy-token-for-test", ...env },
      fetch: (async () => assert.fail("問い合わせない")) as typeof fetch,
    });
    for (const value of [TOKEN, GH_OAUTH]) assert.ok(!JSON.stringify(checks).includes(value), "値を出さない");
    return checks.filter((c) => c.level === "ng" && c.name.includes("env")).map((c) => c.detail).join("\n");
  };
  const service = (env: Record<string, string>) => ({ services: { db: { image: "x", ready: "x", env } } });

  it("Claude や GitHub の認証情報と同じ値なら、サービスのものも、項目と変数の名前を示して NG にする", async () => {
    for (const name of ["GITHUB_TOKEN", "COPILOT_GITHUB_TOKEN", "ANTHROPIC_API_KEY"]) {
      assert.match(await run({ env: { MINE: `${TOKEN}\n` } }, { [name]: TOKEN }), new RegExp(`env\\.MINE .*${name}`));
      assert.match(await run(service({ MINE: TOKEN }), { [name]: TOKEN }), new RegExp(`services\\.db\\.env\\.MINE .*${name}`));
    }
  });

  it("gh auth token の値（gho_）なら NG にする", async () => {
    assert.match(await run({ env: { MINE: GH_OAUTH } }, {}), /env\.MINE .*gh auth token/);
    assert.match(await run(service({ MINE: GH_OAUTH }), {}), /services\.db\.env\.MINE .*gh auth token/);
  });

  it("関係のない値と、偶然同じになる短い値は使える", async () => {
    assert.equal(await run({ env: { CI: "1", MINE: "value-for-test" }, ...service({ EMPTY: "" }) }, { GH_TOKEN: "1", GITHUB_TOKEN: TOKEN }), "");
  });
});

/** 指示書をコミットした clone と、registries を持つスタックで、containerFlow を動かす。コンテナは用意しない */
function flowRun(registries = [registry()], def: Record<string, unknown> = {}) {
  const c = clone();
  writeFileSync(join(c.workdir, "spec.md"), "仕様");
  commitAll(c.workdir);
  c.req.stack = "a";
  let containers = 0;
  const flow = containerFlow({
    stacksDir: stacks({ ...MINIMAL, registries, ...def }), onLine: () => {},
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

  it("短すぎる値なら、変数名を示して止める。その値で、記録を伏せ字にしない", async () => {
    process.env[TOKEN_ENV] = "prod_impl";
    const s = flowRun();
    assert.equal(await s.run(), 30);
    assert.match(s.status().error!.message, new RegExp(`${TOKEN_ENV}.*短`));
    assert.equal(s.status().error!.retryable, false);
    assert.equal(s.containers(), 0);
    hideSecrets(["test"]);
    assert.equal(createRedactor({})("test_impl"), "test_impl");
  });

  it("GITHUB_TOKEN と同じ値なら、両方の変数名を示し、コンテナを用意せずに止める。値は出さない", async () => {
    const value = process.env.GITHUB_TOKEN!;
    process.env[TOKEN_ENV] = value;
    const s = flowRun();
    assert.equal(await s.run(), 30);
    const { message, retryable } = s.status().error!;
    for (const name of [TOKEN_ENV, "GITHUB_TOKEN"]) assert.ok(message.includes(name), message);
    assert.equal(retryable, false);
    assert.equal(s.containers(), 0);
    assert.ok(!(JSON.stringify(s.status()) + s.events()).includes(value), "値を出さない");
  });

  it("gh auth token の値（gho_）なら、変数名を示し、コンテナを用意せずに止める。値は出さない", async () => {
    process.env[TOKEN_ENV] = GH_OAUTH;
    const s = flowRun();
    assert.equal(await s.run(), 30);
    const { message, retryable } = s.status().error!;
    assert.match(message, new RegExp(`${TOKEN_ENV}.*gh auth token`));
    assert.equal(retryable, false);
    assert.equal(s.containers(), 0);
    assert.ok(!(JSON.stringify(s.status()) + s.events()).includes(GH_OAUTH), "値を出さない");
  });

  it("スタックの env の値が GITHUB_TOKEN と同じなら、項目と変数の名前を示し、コンテナを用意せずに止める。値は出さない", async () => {
    const value = process.env.GITHUB_TOKEN!;
    for (const [def, item] of [
      [{ env: { MINE: value } }, "env.MINE"],
      [{ services: { db: { image: "x", ready: "x", env: { MINE: value } } } }, "services.db.env.MINE"],
    ] as const) {
      const s = flowRun([], def);
      assert.equal(await s.run(), 30);
      const { code, message, retryable } = s.status().error!;
      for (const name of [item, "GITHUB_TOKEN"]) assert.ok(message.includes(name), message);
      assert.deepEqual([code, retryable, s.containers()], ["STACK_INVALID", false, 0]);
      assert.ok(!(JSON.stringify(s.status()) + s.events()).includes(value), "値を出さない");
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

  for (const offset of [64 * 1024, 1024 * 1024, 8 * 1024 * 1024]) {
    it(`大きなファイルの ${offset} バイト目をまたぐ位置のトークンも見つける`, async () => {
      const s = flowRun();
      const content = Buffer.alloc(offset + 1024, "x");
      content.write(TOKEN, offset - 10);
      writeFileSync(join(s.workdir, "big.bin"), content);
      await s.run();
      assert.equal(s.stashes(), "");
      assert.equal(s.changes(), "");
      assertNoTokenCommit(s.workdir);
    });
  }

  it("git に入れた中身を消せなければ、変更は捨てて、残っていることを知らせる", async () => {
    const s = flowRun();
    const leak = join(s.workdir, "leak.txt");
    writeFileSync(leak, TOKEN);
    // pack に入った中身は、prune では消えない
    const blob = sh("git", ["hash-object", "-w", leak], s.workdir);
    spawnSync("git", ["pack-objects", "-q", join(s.workdir, ".git/objects/pack/pack")], { cwd: s.workdir, input: `${blob}\n` });
    await s.run();
    assert.equal(s.changes(), "");
    assert.equal(s.stashes(), "");
    const warned = () => s.events().split("消せませんでした").length - 1;
    assert.equal(warned(), 1);
    await s.run();
    assert.equal(warned(), 2, "消えるまで、次の起動でも知らせる");
    sh("git", ["gc", "-q", "--prune=now"], s.workdir);
    assertNoTokenCommit(s.workdir); // 案内した方法で消える
    await s.run();
    assert.equal(warned(), 2, "消えたら知らせない");
  });

  /** 書きかけの扱いを終えて、コンテナの用意まで進んだ。Docker が無い場所では、prepareImage の前の docker の呼び出しで止まる */
  const assertReachedContainer = (error: { code: string } | null | undefined) =>
    assert.match(error?.code ?? "", /^(STOP|DOCKER_UNAVAILABLE)$/, JSON.stringify(error));

  /** 中身がほぼ 0 の、300MB のファイル */
  function huge(dir: string, tail = "") {
    const path = join(dir, "core.dump");
    writeFileSync(path, "");
    truncateSync(path, 300 * 1024 * 1024);
    appendFileSync(path, tail);
    return path;
  }

  it("無視されない大きなファイルが残っていても、run は失敗せず、stash に退避する", async (t) => {
    const s = flowRun();
    const path = huge(s.workdir);
    t.after(() => rmSync(path, { force: true }));
    await s.run();
    assertReachedContainer(s.status().error);
    assert.match(s.stashes(), /書きかけ/);
    assert.equal(s.changes(), "");
  });

  it("大きなファイルの末尾にあるトークンも見つけて、捨てる", async (t) => {
    const s = flowRun();
    const path = huge(s.workdir, TOKEN);
    t.after(() => rmSync(path, { force: true }));
    await s.run();
    assertReachedContainer(s.status().error);
    assert.equal(s.stashes(), "");
    assert.equal(s.changes(), "");
  });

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
    return Object.assign((env: NodeJS.ProcessEnv = process.env) => prepareRun({ ...options, env }), { spec, stacksDir: options.stacksDir, runsRoot: options.runsRoot });
  }

  it("前回の書きかけをトークンのために捨てたら、利用者に知らせる。捨てていなければ知らせない", async (t) => {
    const saved = { ...process.env };
    Object.assign(process.env, { CLAUDE_CODE_OAUTH_TOKEN: "dummy-token-for-test", GITHUB_TOKEN: "dummy-github-token-for-test" });
    for (const who of ["AUTHOR", "COMMITTER"]) Object.assign(process.env, { [`GIT_${who}_NAME`]: "t", [`GIT_${who}_EMAIL`]: "t@t" });
    t.after(() => void (process.env = saved));
    let output = "";
    for (const m of ["log", "error"] as const) t.mock.method(console, m, (s: string) => void (output += `${s}\n`));
    const p = human();
    const args = ["run", "--spec", p.spec, "--stack", "a", "--stacks-dir", p.stacksDir, "--github", "o/r", "--name", "private-deps", "--runs-root", p.runsRoot];
    const run = async () => {
      output = "";
      let workdir = "";
      let out = "";
      const code = await main(args, { flow: async (ctx) => ((workdir = ctx.req.workdir), (out = ctx.req.outputDir), { state: "succeeded" }) });
      assert.equal(code, 0, output);
      return { workdir, out, shown: () => output + readFileSync(join(out, "events.jsonl"), "utf8") };
    };
    const discarded = /トークン[^\n]*捨て/;
    const first = await run();
    writeFileSync(join(first.workdir, "other.txt"), "書きかけ");
    // events.jsonl は run をまたいで残るので、捨てない場合を先に確かめる
    assert.doesNotMatch((await run()).shown(), discarded);
    writeFileSync(join(first.workdir, ".npmrc"), `//${HOST}/:_authToken=${TOKEN}\n`);
    const last = await run();
    assert.match(last.shown(), discarded);
    assert.ok(!last.shown().includes(TOKEN));
  });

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

describe("コマンドの出力を切り詰めるときの伏せ字", () => {
  it("切れ目にかかったトークンの断片が、エラーの文に残らない", async () => {
    hideSecrets([TOKEN]);
    const rest = 10;
    // 末尾の 2,000 文字が、トークンの後ろから 10 文字目で始まる出力
    const tail = `${"x".repeat(100)}${TOKEN}${"y".repeat(2_000 - rest)}`;
    const nothing = async () => [];
    const loop = new ImplLoop({
      ctx: { req: { outputDir: mkdtempSync(join(tmpdir(), "out-")), git: { baseSha: "base" } }, emit: () => {} } as unknown as FlowContext,
      sandbox: {
        depDirs: [], restart: async () => {}, resetServices: async () => {}, assertServicesRunning: async () => {},
        exec: async () => ({ code: 1, timedOut: false, tail }),
      },
      tree: { phaseCommits: nothing, stage: nothing, revertFilters: nothing, discardUnstaged: async () => {} },
      stack: { test: "true", setup: [], registries: [registry()], allowHosts: [], services: {} },
      protect: [], log: () => {}, warn: () => {},
    } as unknown as ImplLoopOptions);
    await assert.rejects(loop.prepare(), (e: Error) => {
      assert.equal((e as RunFailure).code, "BASELINE_TESTS_FAILED", e.message);
      assert.ok(e.message.includes("yyyy"), "出力の末尾は残る");
      assert.ok(!e.message.includes(TOKEN.slice(-rest)), "トークンの断片が残っています");
      return true;
    });
  });
});

describe("長い出力を切るときの伏せ字", () => {
  before(() => hideSecrets([TOKEN]));
  /** chunks を順に渡し、出てきた行を返す */
  function linesOf(chunks: string[]) {
    const lines: string[] = [];
    const splitter = new LineSplitter((l) => lines.push(l));
    chunks.forEach((c) => splitter.push(c));
    splitter.end();
    return lines;
  }
  /** どの長さの断片も残っていない */
  const assertHidden = (text: string) => {
    for (const part of [TOKEN.slice(0, 5), TOKEN.slice(-5)]) assert.ok(!text.includes(part), `断片が残っています: ${text.slice(-60)}`);
  };

  it("改行の無い長い行の切れ目にかかったトークンの断片が残らない。行は上限を超えない", () => {
    for (const margin of [0, 1_000, 1_024, 2_000]) {
      for (let kept = 1; kept < TOKEN.length; kept += 5) {
        const long = `${"x".repeat(MAX_LINE + margin - kept)}${TOKEN}${"y".repeat(20_000)}`;
        for (const chunks of [[long], [`${long}\n`], [long.slice(0, MAX_LINE), long.slice(MAX_LINE)], long.match(/.{1,4096}/g)!]) {
          const lines = linesOf(chunks);
          assert.equal(lines.length, 1);
          assert.ok(lines[0]!.length <= MAX_LINE);
          assertHidden(lines[0]!);
        }
      }
    }
  });

  it("伏せて短くなった行でも、溜める上限で切れたトークンの断片が前に出てこない", () => {
    const [line] = linesOf([TOKEN.repeat(2_000)]);
    assertHidden(line!);
  });

  it("チャンクの途中で分かれたトークンも伏せ、ほかの行はそのまま渡す", () => {
    assert.deepEqual(linesOf(["a\r\nvalue=", TOKEN.slice(0, 9), `${TOKEN.slice(9)}\n\nb`]), ["a", "value=***", "", "b"]);
    assert.deepEqual(linesOf([`${"z".repeat(MAX_LINE)}\n`]), ["z".repeat(MAX_LINE)]);
  });

  it("Claude の失敗の文を切るときも、トークンの断片が残らない", async () => {
    const stdout = JSON.stringify({ is_error: true, result: `${"x".repeat(990)}${TOKEN}` });
    const sandbox = { execFile: async () => ({ code: 1, timedOut: false, stdout, tail: "" }) } as unknown as Parameters<typeof askClaude>[0];
    const request = { systemPrompt: "", input: "", output: z.object({}), access: "read", auth: {}, signal: new AbortController().signal, timeoutMs: 10_000, log: () => {} };
    await assert.rejects(askClaude(sandbox, request as unknown as Parameters<typeof askClaude>[1]), (e: Error) => {
      assert.match(e.message, /xxx/);
      assertHidden(e.message);
      return true;
    });
  });
});

describe("作業用コンテナで読み込む設定（preload）", () => {
  const SCOPE = "@My_Org";
  /** preload を読ませて、.npmrc のある場所で Node.js を起動する */
  function preloaded(script: string, args: string[], { npmrc = "", scope = "@my-org", other = "" } = {}) {
    const dir = mkdtempSync(join(tmpdir(), "preload-"));
    const preload = join(dir, "preload.cjs");
    writeFileSync(preload, preloadScript([{ ...registry({ scope }), token: TOKEN }]));
    writeFileSync(join(dir, ".npmrc"), npmrc);
    mkdirSync(join(dir, "sub"));
    mkdirSync(join(dir, "other/pkg"), { recursive: true });
    writeFileSync(join(dir, "other/.npmrc"), other);
    const env = { PATH: process.env.PATH, HOME: dir };
    const r = spawnSync(process.execPath, ["--require", preload, script, ...args], { cwd: join(dir, "sub"), env, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  }
  /** name という名前のスクリプトとして起動し、引数と環境変数を返す */
  function inspect(name: string, options?: Parameters<typeof preloaded>[2], args = ["install"]) {
    const script = join(mkdtempSync(join(tmpdir(), "bin-")), name);
    writeFileSync(script, "console.log(JSON.stringify({ args: process.argv.slice(2), env: process.env }));");
    return JSON.parse(preloaded(script, args, options)) as { args: string[]; env: Record<string, string> };
  }

  it("上の階層の .npmrc にある、同じ host のパス付きの認証の行も上書きする。ほかの host の行は変えない", () => {
    const npmrc = [`//${HOST}/download/:_authToken=\${NODE_AUTH_TOKEN}`, "//other.example.com/path/:_authToken=keep", ""].join("\n");
    const { env } = inspect("pnpm.cjs", { npmrc });
    assert.equal(env[`npm_config_//${HOST}/:_authToken`], TOKEN);
    assert.equal(env[`npm_config_//${HOST}/download/:_authToken`], TOKEN);
    assert.equal(env["npm_config_//other.example.com/path/:_authToken"], undefined);
    assert.ok(env.NODE_AUTH_TOKEN, "上書きする行が参照する変数は、未定義にしない");
  });

  it("--prefix、-C、--dir で指定した場所と、その上の .npmrc の行も上書きする", () => {
    const other = `//${HOST}/download/:_authToken=\${OTHER_TOKEN}\n`;
    const key = `npm_config_//${HOST}/download/:_authToken`;
    const used: [string, string[]][] = [
      ["npm-cli.js", ["--prefix", "../other", "ci"]], ["npm-cli.js", ["ci", "--prefix=../other/pkg"]], ["npm-cli.js", ["-C", "../other", "ci"]],
      ["pnpm.cjs", ["-C", "../other", "install"]], ["pnpm.mjs", ["--dir=../other/pkg", "install"]], ["pnpm.cjs", ["install", "--dir", "../other"]],
      ["pnpm.js", ["--prefix", "../other", "install"]],
    ];
    for (const [name, args] of used) {
      const r = inspect(name, { other }, args);
      assert.equal(r.env[key], TOKEN, `${name} ${args.join(" ")}`);
      assert.ok(r.env.OTHER_TOKEN);
      assert.deepEqual(r.args, args);
    }
    const unused: [string, string[]][] = [["npm-cli.js", ["run", "x", "--", "--prefix", "../other"]], ["npm-cli.js", ["ci", "--prefix"]], ["tool.js", ["-C", "../other"]]];
    for (const [name, args] of unused) assert.equal(inspect(name, { other }, args).env[key], undefined, `${name} ${args.join(" ")}`);
  });

  it("pnpm 11 以降が読む形でも、スコープごとの対応とトークンを渡す", () => {
    const { env } = inspect("pnpm.mjs", { scope: SCOPE });
    assert.deepEqual(JSON.parse(env.pnpm_config__auth!), { [`https://${HOST}`]: { [SCOPE]: { authToken: TOKEN } } });
    const script = preloadScript([{ ...registry(), token: TOKEN }, { ...registry({ scope: "@other-org" }), token: TOKEN }]);
    const file = join(mkdtempSync(join(tmpdir(), "preload-")), "p.cjs");
    writeFileSync(file, `${script}\nconsole.log(process.env.pnpm_config__auth);`);
    const out = spawnSync(process.execPath, [file], { encoding: "utf8" }).stdout;
    assert.deepEqual(Object.keys(JSON.parse(out)[`https://${HOST}`]), ["@my-org", "@other-org"]);
  });

  for (const scope of [SCOPE, "@my_org", "@MyOrg"]) {
    it(`npm では、${scope} の対応を引数にも足す。元の引数は残し、トークンは引数に出さない`, () => {
      const { args } = inspect("npm-cli.js", { scope });
      assert.ok(args.includes(`--${scope}:registry=https://${HOST}/`), args.join(" "));
      assert.ok(args.includes("install"));
      assert.ok(!args.join(" ").includes(TOKEN));
    });
  }

  it("pnpm と、名前を変えなくてよいスコープの npm には、引数を足さない", () => {
    assert.deepEqual(inspect("pnpm.cjs", { scope: SCOPE }).args, ["install"]);
    assert.deepEqual(inspect("npm-cli.js").args, ["install"]);
  });

  it("本物の npm が、_ と大文字を含むスコープの対応を、.npmrc より優先して読む", () => {
    const npm = join(dirname(process.execPath), "../lib/node_modules/npm/bin/npm-cli.js");
    const out = preloaded(npm, ["config", "get", `${SCOPE}:registry`], { scope: SCOPE, npmrc: `${SCOPE}:registry=https://wrong.example.com/\n` });
    assert.equal(out.trim(), `https://${HOST}/`);
  });
});

describe("認証の失敗の説明", () => {
  const registries = [registry()];
  const refused: [string, string][] = [
    ["npm の 401", `npm error code E401\nnpm error 401 Unauthorized - GET https://${HOST}/@my-org%2fhello`],
    ["npm の 403", `npm error code E403\nnpm error 403 403 Forbidden - GET https://${HOST}/@my-org%2fhello`],
    ["URL を出さない npm の E401", "npm error code E401\nnpm error Incorrect or missing password."],
    ["pnpm の 401", ` ERR_PNPM_FETCH_401  GET https://${HOST}/@my-org%2Fhello: Unauthorized - 401`],
    ["pnpm の 403（tarball）", ` ERR_PNPM_FETCH_403  GET https://${HOST}:443/download/@my-org/hello/1.0.0/pkg.tgz: Forbidden - 403`],
  ];
  for (const [what, output] of refused) {
    it(`${what}には、host と tokenEnv の名前を示す`, () => {
      const hint = registryAuthHint(output, registries);
      assert.ok(hint?.includes(HOST) && hint.includes(TOKEN_ENV), `${hint}`);
    });
  }

  const unrelated: [string, string][] = [
    ["関係のない host の npm の 401", "npm error code E401\nnpm error 401 Unauthorized - GET https://other.example.com/pkg"],
    ["関係のない host の pnpm の 401", " ERR_PNPM_FETCH_401  GET https://other.example.com/pkg: Unauthorized - 401"],
    ["名前が後ろに続く別の host の 401", ` ERR_PNPM_FETCH_401  GET https://${HOST}.example.com/pkg: Unauthorized - 401`],
    ["レジストリの 404", ` ERR_PNPM_FETCH_404  GET https://${HOST}/@my-org%2Fnone: Not Found - 404`],
  ];
  for (const [what, output] of unrelated) {
    it(`${what}には、付けない`, () => assert.equal(registryAuthHint(output, registries), null));
  }
});
