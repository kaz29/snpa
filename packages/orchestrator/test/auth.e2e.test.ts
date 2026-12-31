import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { T, body, dirOf, sleep, type Setup } from "./helpers.js";
import { fakeGitHub, project, projectsRoot, snpaStart, type GitHub } from "./projects-helpers.js";

/* プロジェクトごとの認証情報（docs/specs/issue-226.md） */

const all = (dir: string, ...more: string[]) => ["--all", "--projects-dir", dir, ...more];
const script = (name: string) => [process.execPath, "--import", import.meta.resolve("tsx"), resolve(import.meta.dirname, name)];

/** 起動した環境。値はすべて secret- で始め、漏れを探せるようにする */
const HOST = {
  GITHUB_TOKEN: "secret-common-github",
  CLAUDE_CODE_OAUTH_TOKEN: "secret-common-oauth",
  ANTHROPIC_API_KEY: "secret-common-apikey",
  ANTHROPIC_AUTH_TOKEN: "secret-common-auth-token",
  GH_TOKEN: "secret-common-gh",
  GH_ENTERPRISE_TOKEN: "secret-common-gh-enterprise",
  GITHUB_ENTERPRISE_TOKEN: "secret-common-github-enterprise",
};
const DEDICATED = {
  GITHUB_TOKEN_ORDER_API: "secret-order-github",
  ANTHROPIC_API_KEY_ORDER_API: "secret-order-apikey",
  CLAUDE_TOKEN_BILLING: "secret-billing-oauth",
};

/** 子プロセスに届くはずの認証情報。ここに無い変数は、届いてはいけない */
const EXPECTED: Record<string, Record<string, string>> = {
  // GitHub も Claude も専用
  "order-api": { GITHUB_TOKEN: DEDICATED.GITHUB_TOKEN_ORDER_API, ANTHROPIC_API_KEY: DEDICATED.ANTHROPIC_API_KEY_ORDER_API },
  // Claude だけ専用
  "billing-api": {
    GITHUB_TOKEN: HOST.GITHUB_TOKEN,
    CLAUDE_CODE_OAUTH_TOKEN: DEDICATED.CLAUDE_TOKEN_BILLING,
    GH_TOKEN: HOST.GH_TOKEN,
    GH_ENTERPRISE_TOKEN: HOST.GH_ENTERPRISE_TOKEN,
    GITHUB_ENTERPRISE_TOKEN: HOST.GITHUB_ENTERPRISE_TOKEN,
  },
  // auth が無ければ、今までと同じ
  "user-api": HOST,
};
const AUTH: Record<string, Record<string, string> | undefined> = {
  "order-api": { githubTokenEnv: "GITHUB_TOKEN_ORDER_API", anthropicApiKeyEnv: "ANTHROPIC_API_KEY_ORDER_API" },
  "billing-api": { claudeOauthTokenEnv: "CLAUDE_TOKEN_BILLING" },
  "user-api": undefined,
};
const NAMES = Object.keys(EXPECTED);
/** order-api だけを動かすときは、ほかのプロジェクト用の変数を置かない（どの auth にも無い変数は、そのまま渡るため） */
const ORDER_ONLY = { CLAUDE_TOKEN_BILLING: undefined };

function add(dir: string, gh: GitHub, name: string, auth: unknown = AUTH[name], file: Record<string, unknown> = {}, repo: Record<string, unknown> = {}): Setup {
  return project(dir, gh, name, {
    config: { sandbox: { cli: script("auth-sandbox.ts"), cleanIntervalMs: 200 } },
    // runsRoot は省略時と同じ場所。1 件の起動（-f）でも使うので書く
    file: { runsRoot: join(dir, name, "runs"), proposer: { command: [...script("auth-proposer.ts"), name] }, ...(auth === undefined || auth === null ? {} : { auth }), ...file },
    repo,
  }).s;
}

/** 呼ばれ方と環境変数を残す git を PATH の先頭に置き、子プロセスの記録先を用意する */
function recorder() {
  const root = mkdtempSync(join(tmpdir(), "auth-rec-"));
  const bin = join(root, "bin");
  const log = join(root, "log");
  mkdirSync(bin);
  mkdirSync(log);
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  writeFileSync(
    join(bin, "git"),
    `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(log)} + "/" + require("node:crypto").randomUUID() + ".json", JSON.stringify({ who: "git", where: process.cwd() + " " + args.join(" "), env: process.env }));
const r = require("node:child_process").spawnSync(${JSON.stringify(real)}, args, { stdio: "inherit" });
process.exit(r.status ?? 1);
`,
    { mode: 0o755 },
  );
  const env = { ...HOST, ...DEDICATED, SNPA_TEST_ENVLOG: log, PATH: `${bin}${delimiter}${process.env.PATH}` };
  /** 届いた認証情報だけを取り出した記録 */
  const calls = () =>
    readdirSync(log).flatMap((f) => {
      let c: { who: string; where: string; env: Record<string, string> };
      try {
        c = JSON.parse(readFileSync(join(log, f), "utf8"));
      } catch {
        return []; // 書いている途中
      }
      const auth = Object.fromEntries(Object.entries(c.env).filter(([k, v]) => k in HOST || k in DEDICATED || v.includes("secret-")));
      const name = /\/projects\/([^/]+)\//.exec(c.where)?.[1] ?? "?";
      return [{ who: c.who, where: c.where, name, env: auth }];
    });
  return { env, calls };
}

/** who の呼び出しが names のすべてにあり、どれも、そのプロジェクトの認証情報だけを受け取っている */
function checkChildren(rec: ReturnType<typeof recorder>, whos: string[], names: string[]) {
  const calls = rec.calls();
  for (const who of whos) {
    for (const name of names) assert.ok(calls.some((c) => c.who === who && c.name === name), `${name} の ${who} が呼ばれていない`);
  }
  for (const c of calls) {
    assert.ok(names.includes(c.name), `どのプロジェクトか分からない: ${c.who} ${c.where}`);
    assert.deepEqual(c.env, EXPECTED[c.name], `${c.name} の ${c.who}: ${c.where}`);
  }
}

/** GitHub への要求が、すべてそのプロジェクトのトークンを使っている */
function checkGitHub(gh: GitHub, names: string[]) {
  for (const name of names) {
    const sent = [...gh.requests, ...gh.graphql].filter((r) => r.repo === name);
    assert.ok(sent.length > 0, `${name} の要求が無い`);
    assert.deepEqual([...new Set(sent.map((r) => r.auth))], [`Bearer ${EXPECTED[name]!.GITHUB_TOKEN}`], name);
  }
}

/** dir の下のすべてのファイル */
const filesUnder = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesUnder(join(dir, e.name)) : e.isFile() ? [join(dir, e.name)] : []));

function noSecrets(output: string, dir?: string) {
  assert.ok(!output.includes("secret-"), output);
  if (!dir) return;
  for (const f of filesUnder(dir).filter((f) => !f.endsWith("config.yaml"))) assert.ok(!readFileSync(f, "utf8").includes("secret-"), f);
}

const addIssue = (s: Setup, n: number, title: string) => s.tracker.add({ number: n, title, body, labels: ["ai:ready"] });
const labeled = (s: Setup, n: number, label: string) => s.tracker.labelsOf(String(n)).includes(label);

describe("プロジェクトごとの認証情報: 常駐", { concurrency: 3 }, () => {
  it("GitHub への要求と、sandbox の run と clean、proposer、git には、そのプロジェクトの認証情報だけが渡る。値は出さない", T, async () => {
    const gh = await fakeGitHub();
    const dir = projectsRoot();
    const rec = recorder();
    const projects = NAMES.map((name) => add(dir, gh, name));
    for (const s of projects) {
      addIssue(s, 1, "[ok]");
      addIssue(s, 2, "[blocked]");
    }
    const p = snpaStart(all(dir), { env: rec.env });
    await p.wait(() => projects.every((s) => labeled(s, 1, "ai:review") && labeled(s, 2, "ai:blocked")), "review と blocked");
    for (const s of projects) s.tracker.close("1");
    await p.wait(() => projects.every((s) => existsSync(join(dirOf(s, 1), "clean.log"))), "clean");
    await p.stop();
    checkGitHub(gh, NAMES);
    checkChildren(rec, ["run", "clean", "proposer", "git"], NAMES);
    noSecrets(p.output(), dir);
  });

  it("取り除いた認証情報と同じ値の変数は渡さず、起動時に変数名を示す。値は出さない", T, async () => {
    const gh = await fakeGitHub();
    const dir = projectsRoot();
    const rec = recorder();
    const s = add(dir, gh, "order-api");
    addIssue(s, 1, "[ok]");
    const p = snpaStart(all(dir), { env: { ...rec.env, ...ORDER_ONLY, MY_NPM_ALIAS: HOST.GITHUB_TOKEN } });
    await p.wait(() => labeled(s, 1, "ai:review"), "review");
    await p.stop();
    checkChildren(rec, ["run", "git"], ["order-api"]);
    assert.match(p.output(), /MY_NPM_ALIAS.*credential helper/);
    noSecrets(p.output(), dir);
  });

  it("全プロジェクトが githubTokenEnv を書いていれば、共通の GITHUB_TOKEN は無くてもよい", T, async () => {
    const gh = await fakeGitHub();
    const dir = projectsRoot();
    const rec = recorder();
    const s = add(dir, gh, "order-api");
    addIssue(s, 1, "[ok]");
    const p = snpaStart(all(dir), { env: { ...rec.env, ...ORDER_ONLY, GITHUB_TOKEN: undefined } });
    await p.wait(() => labeled(s, 1, "ai:review"), "review");
    await p.stop();
    checkGitHub(gh, ["order-api"]);
    checkChildren(rec, ["run", "git"], ["order-api"]);
  });

  it("1 件の snpa start でも、同じ設定が効く", T, async () => {
    const gh = await fakeGitHub();
    const dir = projectsRoot();
    const rec = recorder();
    const s = add(dir, gh, "order-api");
    addIssue(s, 1, "[ok]");
    const p = snpaStart(["-f", join(dir, "order-api", "config.yaml")], { env: { ...rec.env, ...ORDER_ONLY, GITHUB_TOKEN: undefined } });
    await p.wait(() => labeled(s, 1, "ai:review"), "review");
    await p.stop();
    checkGitHub(gh, ["order-api"]);
    checkChildren(rec, ["run", "git"], ["order-api"]);
    noSecrets(p.output(), dir);
  });

  it("auth に共通の変数名を書いたプロジェクトがあっても、auth の無いプロジェクトは共通の値を使う", T, async () => {
    const gh = await fakeGitHub();
    const dir = projectsRoot();
    const rec = recorder();
    // 共通の 2 つのうち、API キーだけを使う指定
    const a = add(dir, gh, "order-api", { githubTokenEnv: "GITHUB_TOKEN", anthropicApiKeyEnv: "ANTHROPIC_API_KEY" });
    const b = add(dir, gh, "user-api");
    addIssue(a, 1, "[ok]");
    addIssue(b, 1, "[ok]");
    // どの auth にも無い変数は置かない
    const unused = Object.fromEntries(Object.keys(DEDICATED).map((k) => [k, undefined]));
    const p = snpaStart(all(dir), { env: { ...rec.env, ...unused } });
    await p.wait(() => labeled(a, 1, "ai:review") && labeled(b, 1, "ai:review"), "review");
    await p.stop();
    const envOf = (name: string) => rec.calls().find((c) => c.who === "run" && c.name === name)!.env;
    assert.deepEqual(envOf("order-api"), { GITHUB_TOKEN: HOST.GITHUB_TOKEN, ANTHROPIC_API_KEY: HOST.ANTHROPIC_API_KEY });
    assert.deepEqual(envOf("user-api"), HOST);
  });

  it("rate limit の待ちは、同じトークンのプロジェクトだけで共有し、別のトークンのプロジェクトは続く", T, async () => {
    const gh = await fakeGitHub();
    const dir = projectsRoot();
    add(dir, gh, "order-api", null);
    // 変数の名前は違っても、値が共通のトークンと同じ
    add(dir, gh, "billing-api", { githubTokenEnv: "GITHUB_TOKEN_SAME" });
    add(dir, gh, "user-api", { githubTokenEnv: "GITHUB_TOKEN_ORDER_API" });
    let limit = false;
    let limited = 0;
    gh.respond = (repo) => {
      if (!limit || repo !== "order-api") return null;
      limited++;
      return { status: 429, headers: { "retry-after": "3600" } };
    };
    const names = ["order-api", "billing-api", "user-api"];
    const p = snpaStart(all(dir), { env: { ...HOST, ...DEDICATED, GITHUB_TOKEN_SAME: HOST.GITHUB_TOKEN } });
    await p.wait(() => names.every((n) => gh.count(n) > 0), "すべての要求");
    limit = true;
    await p.wait(() => limited > 0, "rate limit");
    await sleep(500); // 送った後の要求が届くのを待つ
    const before = Object.fromEntries(names.map((n) => [n, gh.count(n)]));
    await p.wait(() => gh.count("user-api") >= before["user-api"]! + 5, "user-api の要求が続く");
    assert.equal(gh.count("billing-api"), before["billing-api"], "同じトークンは待つ");
    assert.equal(gh.count("order-api"), before["order-api"]);
    await p.stop();
  });
});

/** 起動せずに終わり、GitHub を呼ばないことを確かめる */
async function refused(gh: GitHub, args: string[], env: Record<string, string | undefined>) {
  const p = snpaStart(args, { env });
  assert.equal(await p.exitCode(), 2, p.output());
  assert.equal(p.started().length, 0, p.output());
  assert.equal(gh.requests.length, 0, `GitHub を呼ばない:\n${p.output()}`);
  noSecrets(p.output());
  return p.output();
}

describe("プロジェクトごとの認証情報: 起動時の誤り", { concurrency: 4 }, () => {
  for (const [field, variable] of [
    ["githubTokenEnv", "GITHUB_TOKEN_ORDER_API"],
    ["anthropicApiKeyEnv", "ANTHROPIC_API_KEY_ORDER_API"],
    ["claudeOauthTokenEnv", "CLAUDE_TOKEN_BILLING"],
  ] as const) {
    for (const [state, value] of [["無い", undefined], ["空", ""]] as const) {
      it(`${field} の環境変数が${state}ときは、共通の値があっても、プロジェクト名、項目、変数名を示して止める`, T, async () => {
        const gh = await fakeGitHub();
        const dir = projectsRoot();
        add(dir, gh, "order-api", { [field]: variable });
        add(dir, gh, "user-api");
        const env = { ...HOST, ...DEDICATED, [variable]: value };
        const output = await refused(gh, all(dir), env);
        for (const word of ["order-api", field, variable]) assert.ok(output.includes(word), `${word}:\n${output}`);
        // 1 件の起動でも止める
        const single = await refused(gh, ["-f", join(dir, "order-api", "config.yaml")], env);
        for (const word of [field, variable, join(dir, "order-api", "config.yaml")]) assert.ok(single.includes(word), `${word}:\n${single}`);
      });
    }
  }

  it("環境変数の不足は、ほかの誤りとまとめて示し、1 つも起動しない", T, async () => {
    const gh = await fakeGitHub();
    const dir = projectsRoot();
    add(dir, gh, "order-api", { githubTokenEnv: "GITHUB_TOKEN_NONE" });
    add(dir, gh, "billing-api", { claudeOauthTokenEnv: "CLAUDE_TOKEN_NONE" });
    add(dir, gh, "bad-value", undefined, { concurrency: 0 });
    add(dir, gh, "user-api");
    const output = await refused(gh, all(dir), HOST);
    for (const word of ["order-api", "GITHUB_TOKEN_NONE", "billing-api", "CLAUDE_TOKEN_NONE", "bad-value", "concurrency"]) assert.ok(output.includes(word), `${word}:\n${output}`);
    assert.ok(!existsSync(join(dir, "user-api", "runs")), "正しいプロジェクトの runs も作らない");
  });

  it("githubTokenEnv の無いプロジェクトがあれば、共通の GITHUB_TOKEN が要る", T, async () => {
    const gh = await fakeGitHub();
    const dir = projectsRoot();
    add(dir, gh, "order-api");
    add(dir, gh, "user-api");
    const output = await refused(gh, all(dir), { ...HOST, ...DEDICATED, GITHUB_TOKEN: undefined });
    assert.match(output, /GITHUB_TOKEN(?!_)/);
  });

  for (const [name, auth, message] of [
    ["変数名の代わりにトークンを書いた", { githubTokenEnv: "ghp_secretWrittenByMistake" }, /githubTokenEnv/],
    ["Claude の 2 つを両方書いた", { claudeOauthTokenEnv: "CLAUDE_TOKEN_BILLING", anthropicApiKeyEnv: "ANTHROPIC_API_KEY_ORDER_API" }, /claudeOauthTokenEnv[\s\S]*anthropicApiKeyEnv|anthropicApiKeyEnv[\s\S]*claudeOauthTokenEnv/],
    ["auth に知らない項目がある", { githubToken: "ghp_secretWrittenByMistake" }, /auth/],
  ] as const) {
    it(`${name}設定は、起動せずに 2 で終わり、書かれた値を出さない`, T, async () => {
      const gh = await fakeGitHub();
      const dir = projectsRoot();
      add(dir, gh, "order-api", auth);
      for (const args of [all(dir), all(dir, "--check"), ["-f", join(dir, "order-api", "config.yaml")]]) {
        const output = await refused(gh, args, { ...HOST, ...DEDICATED });
        assert.match(output, message);
        assert.ok(!output.includes("WrittenByMistake"), output);
      }
    });
  }
});

describe("プロジェクトごとの認証情報: YAML の誤り", { concurrency: 3 }, () => {
  for (const [name, auth, message] of [
    ["文法の誤りがある", "auth: githubTokenEnv: ghp_WrittenByMistake", /設定を読めません: .*config\.yaml.*1 行目の 7 文字目/],
    ["未定義のエイリアスがある", "auth:\n  githubTokenEnv: *ghp_WrittenByMistake", /設定を読めません: .*config\.yaml/],
  ] as const) {
    it(`${name}設定は、書かれたトークンを出さずに止める`, T, async () => {
      const gh = await fakeGitHub();
      const dir = projectsRoot();
      const path = join(dir, "order-api", "config.yaml");
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, `${auth}\n`);
      for (const args of [all(dir), all(dir, "--check"), ["-f", path]]) {
        const output = await refused(gh, args, HOST);
        assert.match(output, message);
        assert.ok(!output.includes("WrittenByMistake"), output);
      }
    });
  }

  it("値がタグとして読める設定でも、解析の警告で値を出さない", T, async () => {
    const gh = await fakeGitHub();
    const dir = projectsRoot();
    add(dir, gh, "order-api");
    const path = join(dir, "order-api", "config.yaml");
    const text = readFileSync(path, "utf8");
    const tagged = text.replace('"githubTokenEnv":', '"githubTokenEnv": !ghp_WrittenByMistake ');
    assert.notEqual(tagged, text);
    writeFileSync(path, tagged);
    for (const args of [all(dir, "--check"), ["--check", "-f", path]]) {
      const p = snpaStart(args, { env: { ...HOST, ...DEDICATED } });
      assert.equal(await p.exitCode(), 0, p.output());
      assert.ok(!p.output().includes("WrittenByMistake"), p.output());
    }
  });
});

/** `--all --check` の出力のうち、name の見出しから次の見出しまで */
const section = (output: string, name: string) => output.split(/^== /m).find((s) => s.startsWith(`${name}（`)) ?? assert.fail(`${name} の点検が無い:\n${output}`);

describe("プロジェクトごとの認証情報: --check", { concurrency: 3 }, () => {
  async function check(env: Record<string, string | undefined>, projects: [string, unknown?, Record<string, unknown>?][] = NAMES.map((n) => [n])) {
    const gh = await fakeGitHub();
    const dir = projectsRoot();
    const rec = recorder();
    for (const [name, auth = AUTH[name], repo] of projects) add(dir, gh, name, auth, {}, repo);
    const run = async (more: Record<string, string | undefined> = {}, args = all(dir, "--check")) => {
      const p = snpaStart(args, { env: { ...rec.env, ...env, ...more } });
      const code = await p.exitCode();
      noSecrets(p.output());
      return { code, out: p.output() };
    };
    return { gh, dir, rec, run };
  }

  it("GitHub、git、doctor、proposer を、プロジェクトごとの認証情報で点検する", T, async () => {
    const { gh, rec, run } = await check({});
    const { code, out } = await run();
    assert.equal(code, 0, out);
    checkGitHub(gh, NAMES);
    checkChildren(rec, ["doctor", "proposer", "git"], NAMES);
  });

  it("取り除いた認証情報と同じ値の変数は、名前を示して注意にする。関係のないプロジェクトには出さない", T, async () => {
    const { run } = await check({ MY_NPM_ALIAS: HOST.GITHUB_TOKEN }, [["order-api"], ["user-api"]]);
    const { code, out } = await run();
    assert.equal(code, 0, out);
    assert.match(section(out, "order-api"), /^注意 .*MY_NPM_ALIAS.*credential helper/m);
    assert.doesNotMatch(section(out, "user-api"), /MY_NPM_ALIAS/);
  });

  it("1 件の --check でも、そのプロジェクトの認証情報で点検する", T, async () => {
    const { gh, dir, rec, run } = await check({ ...ORDER_ONLY, GITHUB_TOKEN: undefined }, [["order-api"]]);
    const { code, out } = await run({}, ["--check", "-f", join(dir, "order-api", "config.yaml")]);
    assert.equal(code, 0, out);
    checkGitHub(gh, ["order-api"]);
    checkChildren(rec, ["doctor", "proposer", "git"], ["order-api"]);
  });

  for (const [field, variable] of [["githubTokenEnv", "GITHUB_TOKEN_ORDER_API"], ["anthropicApiKeyEnv", "ANTHROPIC_API_KEY_ORDER_API"]] as const) {
    it(`${field} の環境変数が無いプロジェクトは NG にし、共通の値では点検しない。ほかのプロジェクトは点検する`, T, async () => {
      const { gh, rec, run } = await check({ [variable]: undefined });
      const { code, out } = await run();
      assert.equal(code, 1, out);
      const order = section(out, "order-api");
      assert.match(order, new RegExp(`^NG .*(${field}.*${variable}(?!\\w)|${variable}(?!\\w).*${field})`, "m"));
      assert.doesNotMatch(section(out, "user-api"), /^NG /m);
      const common = [HOST.GITHUB_TOKEN, HOST.CLAUDE_CODE_OAUTH_TOKEN, HOST.ANTHROPIC_API_KEY];
      for (const c of rec.calls().filter((c) => c.name === "order-api")) {
        const passed = field === "githubTokenEnv" ? [c.env.GITHUB_TOKEN] : [c.env.CLAUDE_CODE_OAUTH_TOKEN, c.env.ANTHROPIC_API_KEY];
        assert.deepEqual(passed.filter((v) => v !== undefined && common.includes(v)), [], `${c.who} ${c.where}`);
      }
      if (field === "githubTokenEnv") assert.ok([...gh.requests, ...gh.graphql].every((r) => r.repo !== "order-api" || r.auth !== `Bearer ${HOST.GITHUB_TOKEN}`));
    });
  }

  it("点検の文は、そのプロジェクトで実際に使う変数名を示す", T, async () => {
    const { gh, run } = await check({}, [
      ["order-api", undefined, { cloneUrl: "/nonexistent/r.git" }],
      ["user-api"],
    ]);
    gh.respond = () => ({ status: 401 });
    const { code, out } = await run();
    assert.equal(code, 1, out);
    const order = section(out, "order-api");
    assert.match(order, /^NG {3}GitHub の issue: .*GITHUB_TOKEN_ORDER_API/m);
    assert.doesNotMatch(order, /GITHUB_TOKEN(?!_)/);
    assert.match(section(out, "user-api"), /^NG {3}GitHub の issue: .*GITHUB_TOKEN(?!_)/m);
  });

  it("auth のあるプロジェクトで doctor が NG なら、変数名の対応を書き添える。auth が無ければ書き添えない", T, async () => {
    const { run } = await check({ SNPA_TEST_DOCTOR_NG: "1" });
    const { code, out } = await run();
    assert.equal(code, 1, out);
    const line = (to: string, from: string) => new RegExp(`\`?${to}\`? には \`?${from}\`? の値を渡しています`);
    const count = (s: string) => s.split("の値を渡しています").length - 1;
    const order = section(out, "order-api");
    assert.match(order, line("GITHUB_TOKEN", "GITHUB_TOKEN_ORDER_API"));
    assert.match(order, line("ANTHROPIC_API_KEY", "ANTHROPIC_API_KEY_ORDER_API"));
    assert.equal(count(order), 2, order);
    const billing = section(out, "billing-api");
    assert.match(billing, line("CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_TOKEN_BILLING"));
    assert.equal(count(billing), 1, billing);
    const user = section(out, "user-api");
    assert.match(user, /NG {3}Claude の認証: 使えません/);
    assert.equal(count(user), 0, user);
  });
});

it("README、設計書、設定の例に auth の説明があり、決定がある", () => {
  const root = join(dirname(import.meta.dirname), "../..");
  for (const doc of ["packages/cli/README.md", "docs/orchestrator.md", "docs/container.md", "packages/orchestrator/config.example.yaml"]) {
    assert.match(readFileSync(join(root, doc), "utf8"), /githubTokenEnv|claudeOauthTokenEnv|anthropicApiKeyEnv/, doc);
  }
  assert.ok(readdirSync(join(root, "docs/decisions")).some((f) => /^D226-.+\.md$/.test(f)), "docs/decisions/D226-*.md");
});
