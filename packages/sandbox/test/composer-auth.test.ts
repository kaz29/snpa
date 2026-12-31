import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { readStatus } from "@snpa/common";
import { main } from "../src/cli.js";
import { Sandbox } from "../src/container.js";
import { containerFlow } from "../src/container-flow.js";
import { diagnose } from "../src/doctor.js";
import { RunFailure } from "../src/flow.js";
import { prepareRun } from "../src/prepare.js";
import { createRedactor } from "../src/redact.js";
import { executeRun } from "../src/run.js";
import { loadStack, resolveStack, Stack } from "../src/stack.js";
import { clone, commitAll, sh } from "./container-helpers.js";
import {
  BASIC_HOST, BEARER, basic, BEARER_HOST, bearer, composerAuth, ENV, escaped, github, GITHUB_PAT, PASSWORD, SECRETS, setValues, unsetValues, USER, VALUES,
} from "./composer-helpers.js";
import { assertNoTokenCommit } from "./registry-helpers.js";

const MINIMAL = { image: "alpine:3.22", test: "true" };

/** name が a のスタックを置いた場所を作る。JSON は YAML としても読める */
function stacks(def: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), "stacks-"));
  mkdirSync(join(dir, "a"));
  writeFileSync(join(dir, "a", "stack.yaml"), JSON.stringify(def));
  return dir;
}
const load = (auth: unknown, over: Record<string, unknown> = {}) => loadStack(stacks({ ...MINIMAL, ...over, composerAuth: auth }), "a");
function errorsOf(result: ReturnType<typeof loadStack>): string {
  assert.equal(result.ok, false, "エラーになるはず");
  return result.ok ? "" : result.errors.join("\n");
}
const authOf = (r: ReturnType<typeof loadStack>) => {
  assert.equal(r.ok, true, r.ok ? "" : r.errors.join("\n"));
  return (r as unknown as { stack: { composerAuth: unknown[] } }).stack.composerAuth;
};
const assertNoSecret = (text: string) => SECRETS.forEach((s) => assert.ok(!text.includes(s), `秘密情報があります: ${s}\n${text}`));

describe("stack.yaml の composerAuth", () => {
  it("github、http-basic、bearer を書ける。省略もできる", () => {
    assert.deepEqual(authOf(load(composerAuth())), composerAuth());
    assert.equal(loadStack(stacks(MINIMAL), "a").ok, true);
  });

  it("type ごとの必須の項目は、省略できない", () => {
    const required: [Record<string, unknown>, string[]][] = [
      [github(), ["type", "tokenEnv"]],
      [basic(), ["type", "host", "usernameEnv", "passwordEnv"]],
      [bearer(), ["type", "host", "tokenEnv"]],
    ];
    for (const [entry, keys] of required) {
      for (const key of keys) assert.match(errorsOf(load([{ ...entry, [key]: undefined }])), /^composerAuth\.0/m, `${entry.type}: ${key}`);
    }
  });

  it("知らない type と、その type に無い項目は使えない", () => {
    for (const entry of [{ type: "gitlab", tokenEnv: ENV.github }, github({ host: "github.example.com" }), bearer({ usernameEnv: ENV.user }), basic({ tokenEnv: ENV.bearer })]) {
      assert.match(errorsOf(load([entry])), /^composerAuth\.0/m, JSON.stringify(entry));
    }
  });

  it("値は書けない。エラーの文に、書かれた値を出さない", () => {
    const value = "writtensecret123";
    const bad = [
      github({ token: value }), basic({ password: value }), bearer({ token: value }),
      github({ tokenEnv: `\${${value}}` }), basic({ passwordEnv: `${value}==` }), basic({ usernameEnv: `${value} x` }),
      github({ tokenEnv: GITHUB_PAT }), bearer({ tokenEnv: "0123456789abcdef0123456789abcdef01234567" }),
    ];
    for (const entry of bad) {
      const errors = errorsOf(load([entry]));
      assert.match(errors, /^composerAuth\.0/m, JSON.stringify(entry));
      for (const secret of [value, GITHUB_PAT, "0123456789abcdef0123"]) assert.ok(!errors.includes(secret), errors);
    }
  });

  it("Claude と GitHub の認証情報の環境変数は使えない（GH_TOKEN も）", () => {
    for (const name of ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "GITHUB_TOKEN", "GH_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "COPILOT_GITHUB_TOKEN"]) {
      for (const [key, entry] of [["tokenEnv", github({ tokenEnv: name })], ["tokenEnv", bearer({ tokenEnv: name })], ["passwordEnv", basic({ passwordEnv: name })], ["usernameEnv", basic({ usernameEnv: name })]] as const) {
        assert.match(errorsOf(load([entry])), new RegExp(`^composerAuth\\.0\\.${key}: `, "m"), `${key}: ${name}`);
      }
    }
  });

  it("host には、allowHosts と同じ制限がある。大文字は小文字にする", () => {
    for (const host of [`https://${BASIC_HOST}`, `${BASIC_HOST}:443`, `${BASIC_HOST}/p`, "localhost", "10.0.0.1", "192.168.1.2", "[::1]", "*.example.com", "repo"]) {
      for (const entry of [basic({ host }), bearer({ host })]) assert.match(errorsOf(load([entry])), /^composerAuth\.0\.host: /m, host);
    }
    assert.deepEqual(authOf(load([basic({ host: "Repo.Example.COM" })])), [basic()]);
  });

  it("http-basic と bearer の host に、github.com とそのサブドメインは書けない", () => {
    for (const host of ["github.com", "api.github.com", "codeload.github.com", "GitHub.com", "a.b.github.com"]) {
      for (const entry of [basic({ host }), bearer({ host })]) assert.match(errorsOf(load([entry])), /composerAuth[\s\S]*github/i, host);
    }
    for (const host of ["notgithub.com", "github.com.example.com"]) assert.equal(load([bearer({ host })]).ok, true, host);
  });

  it("type: github が 2 つ以上あると、エラーになる", () => {
    assert.match(errorsOf(load([github(), github({ tokenEnv: "OTHER_PAT" })])), /github/);
    assert.match(errorsOf(load([github(), github()])), /github/);
  });

  it("同じ host が 2 つ以上あると、type が違ってもエラーになる。大文字と小文字は区別しない", () => {
    for (const second of [basic(), bearer({ host: BASIC_HOST }), bearer({ host: BASIC_HOST.toUpperCase() })]) {
      assert.ok(errorsOf(load([basic(), second])).toLowerCase().includes(BASIC_HOST), JSON.stringify(second));
    }
  });

  it("env に COMPOSER_AUTH は書けない（composerAuth が無くても）。エラーの文に値を出さない", () => {
    for (const auth of [undefined, composerAuth()]) {
      const errors = errorsOf(load(auth, { env: { COMPOSER_AUTH: '{"x":"writtensecret123"}' } }));
      assert.match(errors, /COMPOSER_AUTH/);
      assert.doesNotMatch(errors, /writtensecret123/);
    }
    assert.match(errorsOf(loadStack(stacks({ extends: "php-composer", env: { COMPOSER_AUTH: "{}" } }), "a")), /COMPOSER_AUTH/);
  });

  it("extends: 項目ごと置き換え、継承後の定義で調べる", () => {
    assert.deepEqual(authOf(loadStack(stacks({ extends: "php-composer", composerAuth: [github()], allowHosts: [] }), "a")), [github()]);
    const source = { name: "a", dir: "/nonexistent", origin: "user" as const, overrides: false, base: { name: "b", dir: "/nonexistent" } };
    const base = { ...MINIMAL, composerAuth: [github(), basic()] };
    assert.deepEqual(authOf(resolveStack(source, {}, base)), [github(), basic()]);
    assert.deepEqual(authOf(resolveStack(source, { composerAuth: [bearer()] }, base)), [bearer()]);
    assert.equal(resolveStack(source, {}, { ...MINIMAL, composerAuth: [github(), github()] }).ok, false);
    assert.match(errorsOf(resolveStack(source, {}, { ...MINIMAL, env: { COMPOSER_AUTH: "{}" } })), /COMPOSER_AUTH/);
  });

  it("registries と一緒に書ける", () => {
    const registries = [{ scope: "@my-org", host: "npm.pkg.github.com", tokenEnv: "MY_NPM_PAT" }];
    assert.deepEqual(authOf(load(composerAuth(), { registries })), composerAuth());
  });

  it("stacks show は composerAuth を表示し、値は出さない", async (t) => {
    setValues();
    t.after(unsetValues);
    let output = "";
    for (const m of ["log", "error"] as const) t.mock.method(console, m, (s: string) => void (output += `${s}\n`));
    assert.equal(await main(["stacks", "show", "a", "--stacks-dir", stacks({ ...MINIMAL, composerAuth: composerAuth() })]), 0, output);
    for (const expected of ["composerAuth", BASIC_HOST, BEARER_HOST, ...Object.values(ENV)]) assert.ok(output.includes(expected), expected);
    assertNoSecret(output);
  });
});

/** 使えない値。[何が, 環境変数, 値] */
const UNUSABLE: [string, string, string | undefined][] = [
  ...Object.values(ENV).flatMap((name): [string, string, string | undefined][] => [["未設定", name, undefined], ["空", name, ""]]),
  ["7 文字の bearer の token", ENV.bearer, "q7Zk2mW"],
  ["7 文字の password", ENV.password, "q7Zk2mW"],
  ["classic PAT", ENV.github, "ghp_0123456789abcdefghij0123456789abcdef"],
  ["github_pat_ で始まらない値", ENV.github, "q7Zk2mWq7Zk2mWq7Zk2mW"],
  ["末尾に CR が付いた GitHub の token", ENV.github, "github_pat_crTest0123456789abcdef\r"],
  ["末尾に LF が付いた bearer の token", ENV.bearer, "lfBearer0123456789\n"],
  ["途中に空白がある bearer の token", ENV.bearer, "spBearer 0123456789"],
  ["全角文字を含む bearer の token", ENV.bearer, "zenBearer０１２３456789"],
];
/** 使える値の境界 */
const USABLE: [string, string, string][] = [
  ["8 文字の bearer の token", ENV.bearer, "q7Zk2mWx"],
  ["8 文字の password", ENV.password, "q7Zk2mWx"],
  ["短いユーザー名", ENV.user, "me"],
  ["空白と非 ASCII の文字を含む password", ENV.password, "pä ss wörd"],
];

describe("doctor: Composer の認証情報", () => {
  const run = async (over: Record<string, string | undefined> = {}, auth: unknown[] = composerAuth()) => {
    const checks = await diagnose({
      stacksDir: stacks({ ...MINIMAL, composerAuth: auth }), stack: "a",
      env: { PATH: process.env.PATH, CLAUDE_CODE_OAUTH_TOKEN: "dummy-token-for-test", GITHUB_TOKEN: "dummy-github-token-for-test", ...VALUES, ...over },
      fetch: (async () => assert.fail("GitHub やリポジトリには問い合わせない")) as typeof fetch,
    });
    const text = JSON.stringify(checks);
    assertNoSecret(text);
    for (const value of Object.values(over)) if (value) assert.ok(value.length < 3 || !text.includes(value), "値を出さない");
    return checks.filter((c) => Object.values(ENV).some((name) => `${c.name} ${c.detail}`.includes(name)));
  };

  for (const [what, name, value] of UNUSABLE) {
    it(`${name} が${what}なら、変数名を示して NG にする`, async () => {
      const checks = await run({ [name]: value });
      assert.ok(checks.some((c) => c.level === "ng" && c.detail.includes(name)), JSON.stringify(checks));
    });
  }

  for (const [what, name, value] of USABLE) {
    it(`${what}は使える`, async () => assert.ok((await run({ [name]: value })).every((c) => c.level !== "ng")));
  }

  it("Claude や GitHub の認証情報と同じ値なら、ユーザー名でも、両方の変数名を示して NG にする", async () => {
    for (const [name, value] of Object.entries(VALUES)) {
      for (const [other, same] of [["GITHUB_TOKEN", value], ["COPILOT_GITHUB_TOKEN", `${value}\n`]] as const) {
        const checks = await run({ [other]: same });
        assert.ok(checks.some((c) => c.level === "ng" && c.detail.includes(name) && c.detail.includes(other)), `${name}: ${JSON.stringify(checks)}`);
      }
    }
  });

  it("gh auth token の値（gho_）なら、どの種類でも NG にする", async () => {
    for (const name of Object.keys(VALUES)) {
      const checks = await run({ [name]: "gho_0123456789abcdefghij0123456789abcdef" });
      assert.ok(checks.some((c) => c.level === "ng" && c.detail.includes(name) && c.detail.includes("gh auth token")), `${name}: ${JSON.stringify(checks)}`);
    }
  });

  it("ユーザー名と password が同じ環境変数でも、短い値なら NG にする", async () => {
    const checks = await run({ [ENV.password]: "app" }, [basic({ usernameEnv: ENV.password })]);
    assert.ok(checks.some((c) => c.level === "ng" && c.detail.includes(ENV.password)), JSON.stringify(checks));
  });

  it("問題が無ければ OK にし、有効かと権限は確かめていないことを示す", async () => {
    const checks = await run();
    assert.ok(checks.length > 0 && checks.every((c) => c.level === "ok"), JSON.stringify(checks));
    const text = checks.map((c) => c.detail).join("\n");
    for (const name of [ENV.github, ENV.password, ENV.bearer]) assert.ok(text.includes(name), text);
    assert.match(text, /権限/);
    assert.match(text, /確かめていま?せん|確かめていない/);
  });
});

/** 指示書をコミットした clone と、composerAuth を持つスタックで、containerFlow を動かす。コンテナは用意しない */
function flowRun(auth = composerAuth()) {
  const c = clone();
  writeFileSync(join(c.workdir, "spec.md"), "仕様");
  commitAll(c.workdir);
  c.req.stack = "a";
  let containers = 0;
  const flow = containerFlow({
    stacksDir: stacks({ ...MINIMAL, composerAuth: auth }), onLine: () => {},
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

describe("run の前の Composer の認証情報の確認", () => {
  after(unsetValues);

  for (const [what, name, value] of UNUSABLE) {
    it(`${name} が${what}なら、変数名を示し、コンテナを用意せずに止める。再試行しない`, async () => {
      setValues();
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
      const s = flowRun();
      assert.equal(await s.run(), 30, JSON.stringify(s.status().error));
      const { message, retryable } = s.status().error!;
      assert.ok(message.includes(name), message);
      assert.equal(retryable, false);
      assert.equal(s.containers(), 0);
      if (value) assert.ok(!(JSON.stringify(s.status()) + s.events()).includes(value), "値を出さない");
    });
  }

  it("Claude の認証情報と同じ値なら、両方の変数名を示し、コンテナを用意せずに止める。値は出さない", async () => {
    setValues();
    const value = process.env.CLAUDE_CODE_OAUTH_TOKEN!;
    process.env[ENV.password] = `${value}\n`;
    const s = flowRun();
    assert.equal(await s.run(), 30);
    const { message, retryable } = s.status().error!;
    for (const name of [ENV.password, "CLAUDE_CODE_OAUTH_TOKEN"]) assert.ok(message.includes(name), message);
    assert.equal(retryable, false);
    assert.equal(s.containers(), 0);
    assert.ok(!(JSON.stringify(s.status()) + s.events()).includes(value), "値を出さない");
  });

  it("password と token は、値そのものと、JSON でエスケープした値を伏せる。ユーザー名は伏せない", async () => {
    setValues();
    await flowRun().run();
    const redact = createRedactor({});
    for (const value of [GITHUB_PAT, PASSWORD, escaped(PASSWORD), BEARER]) assert.ok(!redact(`[${value}]`).includes(value), value);
    assert.ok(!redact(JSON.stringify({ password: PASSWORD })).includes("pw7Marker"));
    assert.equal(redact(`user=${USER}`), `user=${USER}`);
  });

  it("ユーザー名と password が同じ環境変数でも、短い値なら止める", async () => {
    setValues();
    process.env[ENV.password] = "app";
    const s = flowRun([basic({ usernameEnv: ENV.password })]);
    assert.equal(await s.run(), 30, JSON.stringify(s.status().error));
    assert.ok(s.status().error!.message.includes(ENV.password), s.status().error!.message);
    assert.equal(s.containers(), 0);
  });

  it("composerAuth の無いスタックは、Composer の環境変数が無くても、コンテナの用意に進む", async () => {
    unsetValues();
    const s = flowRun([]);
    await s.run();
    assert.match(s.status().error!.code, /^(STOP|DOCKER_UNAVAILABLE)$/, JSON.stringify(s.status().error));
  });
});

describe("Composer の認証情報を含む書きかけ（run の始め）", () => {
  before(setValues);
  after(unsetValues);

  const authJson = (password: string) => JSON.stringify({ "http-basic": { [BASIC_HOST]: { username: USER, password } } }, null, 4);
  const leftovers: [string, (dir: string) => void][] = [
    ["auth.json（エスケープされた password）", (dir) => writeFileSync(join(dir, "auth.json"), authJson(PASSWORD))],
    ["そのままの password", (dir) => writeFileSync(join(dir, ".env"), `PASSWORD=${PASSWORD}\n`)],
    ["バイナリの中のエスケープされた password", (dir) => writeFileSync(join(dir, "blob.bin"), Buffer.concat([Buffer.from([0, 255]), Buffer.from(escaped(PASSWORD)), Buffer.from([0])]))],
    ["GitHub のトークン", (dir) => writeFileSync(join(dir, "spec.md"), `仕様\n${GITHUB_PAT}\n`)],
    ["bearer の token のファイル名", (dir) => writeFileSync(join(dir, `note-${BEARER}.txt`), "x")],
  ];
  for (const [what, write] of leftovers) {
    it(`${what}があれば、stash に退避せず、変更をすべて捨てる`, async () => {
      const s = flowRun();
      write(s.workdir);
      writeFileSync(join(s.workdir, "other.txt"), "ほかの書きかけ");
      await s.run();
      assert.equal(s.stashes(), "");
      assert.equal(s.changes(), "");
      assert.equal(existsSync(join(s.workdir, "other.txt")), false);
      assert.equal(readFileSync(join(s.workdir, "spec.md"), "utf8"), "仕様");
      for (const secret of [GITHUB_PAT, PASSWORD, escaped(PASSWORD), BEARER]) assertNoTokenCommit(s.workdir, secret);
      assertNoSecret(JSON.stringify(s.status()) + s.events());
    });
  }

  it("ユーザー名だけを含む書きかけは、stash に退避する", async () => {
    const s = flowRun();
    writeFileSync(join(s.workdir, "other.txt"), `user=${USER}\n`);
    await s.run();
    assert.match(s.stashes(), /書きかけ/);
    assert.equal(s.changes(), "");
  });
});

describe("非 ASCII の文字を含む値（大きなファイルを分けて読む切れ目）", () => {
  before(setValues);
  after(unsetValues);

  async function assertDiscarded(password: string, offset: number, before: number) {
    process.env[ENV.password] = password;
    const s = flowRun();
    const value = Buffer.from(password);
    const content = Buffer.alloc(offset + value.length + 1024, "x");
    value.copy(content, offset - before);
    writeFileSync(join(s.workdir, "big.bin"), content);
    await s.run();
    assert.match(s.status().error!.code, /^(STOP|DOCKER_UNAVAILABLE)$/, JSON.stringify(s.status().error).slice(0, 1000));
    assert.equal(s.stashes(), "");
    assert.equal(s.changes(), "");
    assertNoTokenCommit(s.workdir, password);
  }

  // 12 万バイト。1 度に読む量（64 KiB まで）より大きいので、切れ目の位置に関係なく、前の末尾が足りないと見つからない
  it("何度かに分けて読まれる長い password も見つける", () => assertDiscarded("あ".repeat(40_000), 64 * 1024, 10));
});

describe("非 ASCII の文字を \\uXXXX にエスケープした password（PHP の json_encode など）", () => {
  after(unsetValues);

  const password = "pässw/örd😀Esc";
  // 順に、json_encode の既定、JSON_UNESCAPED_SLASHES を付けた場合
  for (const written of ["p\\u00e4ssw\\/\\u00f6rd\\ud83d\\ude00Esc", "p\\u00e4ssw/\\u00f6rd\\ud83d\\ude00Esc"]) {
    it(`${written} を伏せ、含む書きかけは stash に退避せず捨てる`, async () => {
      setValues();
      process.env[ENV.password] = password;
      assert.equal(JSON.parse(`"${written}"`), password);
      const s = flowRun();
      writeFileSync(join(s.workdir, "auth.json"), `{"password":"${written}"}`);
      await s.run();
      assert.ok(!createRedactor({})(`[${written}]`).includes(written));
      assert.equal(s.stashes(), "");
      assert.equal(s.changes(), "");
      assertNoTokenCommit(s.workdir, written);
    });
  }
});

describe("末尾に空白や改行が混ざった password（CRLF の .env を読み込んだ場合など）", () => {
  after(unsetValues);

  // 伏せる値はプロセスの中に残るので、ほかのテストと違う値を使う
  const cases: [string, string, string, string][] = [
    ["password の末尾の CRLF", ENV.password, 'tr1mPass"w\\d/Zz', "\r\n"],
    ["password の末尾の空白とタブ", ENV.password, "trimSpaced0123456789", " \t "],
    ["ちょうど 8 文字の password の末尾の改行", ENV.password, "Tr8mEdge", "\n"],
  ];
  for (const [what, name, core, tail] of cases) {
    it(`${what}を除いた値も、伏せる`, async () => {
      setValues();
      process.env[name] = core + tail;
      await flowRun().run();
      const redact = createRedactor({});
      for (const value of [core, escaped(core), core + tail, escaped(core + tail)]) assert.ok(!redact(`[${value}]`).includes(value), JSON.stringify(value));
    });

    it(`${what}を除いた値を含む書きかけは、stash に退避せず、捨てる`, async () => {
      setValues();
      process.env[name] = core + tail;
      // そのままの形と、JSON でエスケープした形
      for (const written of [core, escaped(core)]) {
        const s = flowRun();
        writeFileSync(join(s.workdir, "other.txt"), `[${written}]`);
        await s.run();
        assert.equal(s.stashes(), "", written);
        assert.equal(s.changes(), "", written);
        assertNoTokenCommit(s.workdir, written);
        assert.ok(!(JSON.stringify(s.status()) + s.events()).includes(written));
      }
    });
  }

  it("除くと 8 文字より短くなる値は、除いた形を対象にしない", async () => {
    setValues();
    process.env[ENV.password] = "Sh0rtie\r\n";
    const s = flowRun();
    writeFileSync(join(s.workdir, "other.txt"), "[Sh0rtie]");
    await s.run();
    assert.match(s.stashes(), /書きかけ/);
    assert.equal(createRedactor({})("[Sh0rtie]"), "[Sh0rtie]");
  });
});

describe("run --spec の Composer の認証情報", () => {
  before(setValues);
  after(unsetValues);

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
      source: { spec }, stack: "a", stacksDir: stacks({ ...MINIMAL, composerAuth: composerAuth() }), maxLoops: 3,
      github: "o/r", name: "private-deps", runsRoot: join(root, "runs"), signal: new AbortController().signal,
    };
    return { spec, prepare: (env: NodeJS.ProcessEnv = process.env) => prepareRun({ ...options, env }) };
  }

  it("環境変数が無ければ、変数名を示して始めない", async () => {
    const { [ENV.password]: _, ...env } = process.env;
    await assert.rejects(human().prepare(env), (e: Error) => e.message.includes(ENV.password));
  });

  it("前回の書きかけに値があれば、stash に退避せず、捨てて続ける", async () => {
    const { prepare } = human();
    const { req } = await prepare();
    writeFileSync(join(req.workdir, "auth.json"), JSON.stringify({ bearer: { [BEARER_HOST]: BEARER } }));
    await prepare();
    assert.equal(sh("git", ["stash", "list"], req.workdir), "");
    assert.equal(sh("git", ["status", "--porcelain"], req.workdir), "");
    assertNoTokenCommit(req.workdir, BEARER);
  });

  it("指示書に値があれば、コミットせずに止める", async () => {
    const { spec, prepare } = human();
    writeFileSync(spec, `# 仕様\n${escaped(PASSWORD)}\n`);
    await assert.rejects(prepare(), (e: Error) => {
      assert.ok(e.message.includes(ENV.password), e.message);
      assertNoSecret(e.message);
      return true;
    });
  });
});

/** コンテナを使わずに、setup のコマンドが output を出して失敗したときの説明を得る */
async function setupTail(output: string, auth: unknown[] = composerAuth()) {
  const c = clone();
  const stack = Stack.parse({ ...MINIMAL, setup: ["composer install"], composerAuth: auth });
  const sandbox = { opts: { req: c.req, stack, log: () => {} }, image: "", depDirs: [], exec: async () => ({ code: 1, timedOut: false, tail: output }) };
  const failed = await Sandbox.prototype.setup.call(sandbox as unknown as Sandbox);
  assert.ok(failed!.tail.includes(output), "元の出力は残す");
  return failed!.tail.replace(output, "");
}

describe("setup の Composer の認証の失敗の説明", () => {
  const GITHUB: [string, string[]] = ["github.com", [ENV.github]];
  const BASIC: [string, string[]] = [BASIC_HOST, [ENV.user, ENV.password]];
  const TOKEN: [string, string[]] = [BEARER_HOST, [ENV.bearer]];
  const download = (url: string, status: string) => `  [Composer\\Downloader\\TransportException]\n  The "${url}" file could not be downloaded (HTTP/2 ${status} ):`;
  const refused: [string, string, [string, string[]]][] = [
    ["http-basic の 401", `  Invalid credentials (HTTP 401) for 'https://${BASIC_HOST}/packages.json', aborting.`, BASIC],
    ["http-basic の 403", download(`https://${BASIC_HOST}/packages.json`, "403"), BASIC],
    ["bearer の 404", download(`https://${BEARER_HOST}/packages.json`, "404"), TOKEN],
    ["GitHub の API の 401", download("https://api.github.com/repos/acme/private/zipball/abc", "401"), GITHUB],
    ["GitHub の API の 404", download("https://api.github.com/repos/acme/private/zipball/abc", "404"), GITHUB],
    ["GitHub の SSH での clone の失敗", "  [RuntimeException]\n  Failed to clone the git@github.com:acme/private.git repository, try running in interactive mode", GITHUB],
  ];
  for (const [what, output, [host, names]] of refused) {
    it(`${what}には、認証か権限の可能性と、host、環境変数の名前を示す`, async () => {
      const added = await setupTail(output);
      for (const expected of ["認証", "権限", host, ...names]) assert.ok(added.includes(expected), `${expected}: ${added}`);
      for (const other of Object.values(ENV).filter((n) => !names.includes(n))) assert.ok(!added.includes(other), `関係のない ${other}: ${added}`);
      assertNoSecret(added);
    });
  }

  const unrelated: [string, string, unknown[]?][] = [
    ["関係のない host の 404", download("https://open.example.org/packages.json", "404")],
    ["名前が後ろに続く別の host の 401", download(`https://${BEARER_HOST}.example.org/packages.json`, "401")],
    ["宛先の 500", download(`https://${BEARER_HOST}/packages.json`, "500")],
    ["依存を解決できない失敗", "Your requirements could not be resolved to an installable set of packages."],
    ["GitHub 以外の clone の失敗", "  Failed to clone the git@gitlab.com:acme/private.git repository"],
    ["github が無いスタックの GitHub の clone の失敗", "  Failed to clone the git@github.com:acme/private.git repository", [bearer()]],
    ["composerAuth が無いスタックの 401", download(`https://${BEARER_HOST}/packages.json`, "401"), []],
  ];
  for (const [what, output, auth] of unrelated) {
    it(`${what}には、付けない`, async () => assert.equal((await setupTail(output, auth)).trim(), ""));
  }
});
