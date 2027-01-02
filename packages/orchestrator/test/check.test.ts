import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join, relative, resolve } from "node:path";
import { text } from "node:stream/consumers";
import { describe, it } from "node:test";
import { DOCTOR_WARN } from "@snpa/common";
import { diagnose, formatChecks, type Check, type CheckOptions } from "../src/check.js";
import { Config, Labels } from "../src/orchestrator/config.js";
import { SNPA, setup, sh } from "./helpers.js";

const ALL = Object.values(Labels.parse({}));
const TOKEN = "dummy-token";

/** issue とラベルの一覧だけに答える GitHub。GET 以外は受け付けない */
const github = (labels = ALL, status = 200, graphql = true) =>
  (async (url: string | URL, init?: RequestInit) => {
    const { pathname } = new URL(url);
    if (pathname === "/graphql") {
      assert.doesNotMatch(String(init?.body), /mutation/, "変更しない");
      return Response.json(graphql ? { data: { repository: { id: "x" } } } : { errors: [{ message: "Resource not accessible" }] });
    }
    assert.equal(init?.method, "GET", "変更しない");
    if (status !== 200) return new Response("Bad credentials", { status });
    return Response.json(new URL(url).pathname.endsWith("/labels") ? labels.map((name) => ({ name })) : []);
  }) as typeof fetch;

function base(over: Record<string, unknown> = {}, repo: Record<string, unknown> = {}) {
  const s = setup();
  // 呼ばれ方を残す偽の sandbox CLI
  const cli = join(s.root, "cli.mjs");
  writeFileSync(cli, `console.log("OK   引数: " + process.argv.slice(2).join(" ") + " " + process.env.GIT_AUTHOR_NAME); process.exit(process.argv[2] === "doctor" ? 0 : 1);`);
  const config = Config.parse({
    repo: { owner: "o", name: "r", cloneUrl: s.config.repo.cloneUrl, ...repo },
    runsRoot: join(s.root, "runs"),
    sandbox: { cli: [process.execPath, cli] },
    proposer: { command: [process.execPath, "-e", "process.exit(process.argv.includes('--check') ? 0 : 1)", "--"] },
    ...over,
  });
  // 通常の設定では runsRoot があるものとする。無い場合は、そのテストで別の runsRoot を渡す
  mkdirSync(config.runsRoot);
  return { ...s, config };
}
const run = (config: Config, o: Partial<CheckOptions> = {}) => diagnose({ config, token: TOKEN, fetch: github(), ...o });
const of = (checks: Check[], name: string) => checks.filter((c) => c.name === name);
const levels = (checks: Check[]) => checks.map((c) => c.level);

describe("起動前の点検", { concurrency: true }, () => {
  it("すべてそろっていれば OK。リモートにも runsRoot にも何も残さない", async () => {
    const { config, root } = base();
    const checks = await run(config);
    assert.ok(checks.every((c) => c.level === "ok"), formatChecks(checks));
    assert.match(formatChecks(checks), /前提はそろっています$/);
    assert.equal(sh(root, "--git-dir", config.repo.cloneUrl, "for-each-ref", "--format=%(refname)"), "refs/heads/main");
    assert.deepEqual(readdirSync(config.runsRoot), []);
    assert.ok(!readdirSync(root).some((f) => f.startsWith(".snpa-check-")));
  });

  it("GitHub: トークンが無い、読めない", async () => {
    const { config } = base();
    const none = await run(config, { token: undefined, fetch: (async () => assert.fail("送らない")) as typeof fetch });
    assert.match(of(none, "GitHub の issue")[0]!.detail, /GITHUB_TOKEN が未設定/);
    for (const f of [github(ALL, 401), github(ALL, 404), (async () => { throw new TypeError("fetch failed", { cause: new Error("ECONNREFUSED") }); }) as typeof fetch]) {
      const checks = await run(config, { fetch: f });
      const [c] = of(checks, "GitHub の issue");
      assert.equal(c!.level, "ng");
      assert.match(c!.detail, /401|404|ECONNREFUSED/);
      assert.doesNotMatch(formatChecks(checks), new RegExp(TOKEN));
      assert.equal(of(checks, "ラベル").length, 0, "同じ原因を 2 度出さない");
    }
  });

  it("issue の本文: GraphQL で読めなければ注意。spec: の行がある issue は動くので、NG にしない", async () => {
    const checks = await run(base().config, { fetch: github(ALL, 200, false) });
    const [c] = of(checks, "issue の本文");
    assert.equal(c!.level, "warn");
    assert.match(c!.detail, /spec:.*Resource not accessible/s);
    assert.ok(checks.every((x) => x.level !== "ng"));
  });

  it("GitHub の PR: ブランチか PR を読めなければ NG", async () => {
    const { config, root } = base({}, { baseBranch: "release/1.0" });
    sh(root, "--git-dir", config.repo.cloneUrl, "branch", "release/1.0", "main");
    for (const denied of ["/repos/o/r/git/ref/heads/release/1.0", "/repos/o/r/pulls"]) {
      const f = (async (url: string, init?: RequestInit) =>
        new URL(url).pathname === denied ? new Response("Resource not accessible by personal access token", { status: 403 }) : github()(url, init)) as typeof fetch;
      const checks = await run(config, { fetch: f });
      assert.deepEqual(checks.filter((c) => c.level !== "ok").map((c) => [c.level, c.name]), [["ng", "GitHub の PR"]]);
      assert.match(of(checks, "GitHub の PR")[0]!.detail, /Contents の読み取り/);
    }
  });

  it("ラベル: 着手のラベルが無ければ NG、ほかは注意、大文字と小文字の違いは NG", async () => {
    const { config } = base();
    const check = async (labels: string[], c = config) => of(await run(c, { fetch: github(labels) }), "ラベル");
    const noReady = await check(ALL.filter((l) => l !== "ai:ready"));
    assert.deepEqual(levels(noReady), ["ng"]);
    assert.match(noReady[0]!.detail, /gh label create 'ai:ready' --repo 'o\/r'$/);
    assert.deepEqual(levels(await check(["ai:ready"])), Array(ALL.length - 1).fill("warn"));
    const cased = await check(ALL.map((l) => (l === "ai:review" ? "AI:Review" : l)));
    assert.deepEqual(levels(cased), ["ng"]);
    assert.match(cased[0]!.detail, /AI:Review/);

    const custom = base({ labels: { ready: "it's go" } }, { apiBase: "https://ghe.example.com/api/v3" }).config;
    assert.match((await check(ALL, custom))[0]!.detail, /gh label create 'it'\\''s go' --repo 'ghe\.example\.com\/o\/r'$/);
  });

  it("cloneUrl: 埋め込まれた認証情報は NG にし、値を表示しない", async () => {
    const checks = await run(base({}, { cloneUrl: "https://user:pw12345@example.invalid/r.git" }).config);
    assert.deepEqual(levels(of(checks, "cloneUrl")), ["ng"]);
    assert.equal(of(checks, "push").length, 0);
    assert.doesNotMatch(formatChecks(checks), /12345/);
  });

  it("cloneUrl: 読めない、baseBranch が無い", async () => {
    const missing = await run(base({}, { cloneUrl: "/nonexistent/r.git" }).config);
    assert.match(of(missing, "cloneUrl")[0]!.detail, /読めません.*nonexistent/s);
    const branch = await run(base({}, { baseBranch: "develop" }).config);
    assert.match(of(branch, "cloneUrl")[0]!.detail, /ブランチ develop がありません/);
  });

  it("runsRoot: 作れない場所は NG。それでも sandbox は点検する", async () => {
    const { config, root } = base();
    const file = join(root, "file");
    writeFileSync(file, "");
    const readonly = join(root, "readonly");
    mkdirSync(readonly);
    chmodSync(readonly, 0o555);
    for (const runsRoot of [join(file, "runs"), ...(process.getuid?.() === 0 ? [] : [join(readonly, "runs")])]) {
      const checks = await run({ ...config, runsRoot });
      assert.deepEqual(levels(of(checks, "runsRoot")), ["ng"]);
      assert.deepEqual(levels(of(checks, "sandbox.cli")), ["ok"]);
    }
  });

  it("sandbox.cli: doctor の注意は、日本語と英語のどちらで書かれていても、--check の結果に出る", async () => {
    const { config } = base();
    assert.equal(DOCTOR_WARN.ja, "注意");
    assert.match(DOCTOR_WARN.en, /^[A-Za-z]+$/);
    for (const mark of [DOCTOR_WARN.ja, DOCTOR_WARN.en]) {
      const output = `OK   git: ${mark} ではない行\n${mark} ディスク: 少ない\n\nready`;
      const cli = [process.execPath, "-e", `console.log(${JSON.stringify(output)})`, "--"];
      const checks = await run({ ...config, sandbox: { ...config.sandbox, cli } });
      const [c] = of(checks, "sandbox.cli");
      assert.equal(c!.level, "warn", mark);
      assert.ok(c!.detail.includes(`${mark} ディスク: 少ない`), c!.detail);
      assert.doesNotMatch(c!.detail, /OK   git/);
      assert.match(formatChecks(checks), /ディスク: 少ない/);
    }
  });

  it("sandbox.cli: doctor の結果を伝え、相対パスや起動できないコマンドは NG", async () => {
    const { config, root } = base({ defaultStack: "node-pnpm" });
    const check = async (cli: string[]) => of(await run({ ...config, sandbox: { ...config.sandbox, cli } }), "sandbox.cli")[0]!;
    const script = (code: string) => [process.execPath, "-e", code, "--"];
    const failed = await check(script(`console.log("NG   引数: " + process.argv.slice(1).join(" ") + " " + process.env.GIT_AUTHOR_NAME); process.exit(30)`));
    assert.equal(failed.level, "ng");
    assert.match(failed.detail, /NG   引数: doctor --stack node-pnpm agent-orchestrator/);
    const noted = await check(script(`console.log("OK   git\\n注意 ディスク: 少ない")`));
    assert.deepEqual([noted.level, /git/.test(noted.detail), /ディスク: 少ない/.test(noted.detail)], ["warn", false, true]);
    assert.match((await check([join(root, "none")])).detail, /実行できません.*ENOENT/s);
    // 起動した場所からは見つかるが、run の clone からは見つからない
    assert.equal((await check([process.execPath, "test/../scripts/fake-sandbox.ts"])).level, "ng");
  });

  it("proposer.command: 未設定、起動できない", async () => {
    const { config } = base();
    for (const [proposer, detail] of [
      [undefined, /未設定/], [{ command: ["/nonexistent/x"], timeoutMs: 1 }, /ENOENT/], [{ command: ["false"], timeoutMs: 1 }, /--check/],
    ] as const) {
      const [c] = of(await run({ ...config, proposer: proposer && { ...proposer, command: [...proposer.command] } }), "proposer.command");
      assert.equal(c!.level, "ng");
      assert.match(c!.detail, detail);
    }
  });

  it("実プロセス: snpa start --check は点検だけで終わり、NG があれば 1", async () => {
    const { config, root } = base();
    const server = createServer((req, res) => {
      res.setHeader("Content-Type", "application/json").end(JSON.stringify(req.url === "/graphql" ? { data: { repository: { id: "x" } } } : req.url!.includes("/labels") ? ALL.map((name) => ({ name })) : []));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const path = join(root, "config.json");
    const valid = { ...config, repo: { ...config.repo, apiBase: `http://127.0.0.1:${(server.address() as AddressInfo).port}` } };
    writeFileSync(path, JSON.stringify(valid));
    const main = async (args: string[], env: Record<string, string> = {}) => {
      // 設定を指定しない場合も試すので、開発者の .snpa/config.yaml で本当に常駐しないよう、リポジトリの外で動かす
      const child = spawn(process.execPath, [SNPA, "start", ...args], { cwd: root, env: { ...process.env, GITHUB_TOKEN: TOKEN, ...env }, stdio: ["ignore", "pipe", "pipe"] });
      const code = new Promise((r) => child.on("close", r));
      const [out, err] = await Promise.all([text(child.stdout), text(child.stderr)]);
      return { code: await code, out, err };
    };
    try {
      const good = await main(["--check", path]);
      assert.equal(good.code, 0, good.out + good.err);
      const bad = await main([path, "--check"], { GITHUB_TOKEN: "" });
      assert.equal(bad.code, 1, bad.err);
      assert.match(bad.out, /^NG   GitHub の issue: [\s\S]*^OK   push: [\s\S]*NG が 1 件あります/m);
      // 読めるが、push はできないリモート
      const gitConfig = join(root, "gitconfig");
      writeFileSync(gitConfig, `[url "/nonexistent/"]\n\tpushInsteadOf = ${config.repo.cloneUrl}\n`);
      const readonly = await main(["--check", path], { GIT_CONFIG_GLOBAL: gitConfig });
      assert.equal(readonly.code, 1, readonly.err);
      assert.match(readonly.out, /^OK   cloneUrl: [\s\S]*^NG   push: .*書き込みの権限[\s\S]*NG が 1 件/m);
      for (const args of [[], ["--chekc", path], ["--check", join(root, "none.json")]]) assert.equal((await main(args)).code, 2, args.join(" "));
      // 契約に合わない設定は、点検を始める前に弾く（#113）
      const invalid = join(root, "invalid.json");
      for (const [key, over] of [["maxLoops", { maxLoops: 60 }], ["repo.apiBase", { repo: { ...valid.repo, apiBase: "api.github.com" } }]] as const) {
        writeFileSync(invalid, JSON.stringify({ ...valid, ...over }));
        const r = await main(["--check", invalid]);
        assert.equal(r.code, 2, `${key}: ${r.out}${r.err}`);
        assert.match(r.err, new RegExp(`設定が不正です: [\\s\\S]*→ at ${key}$`, "m"));
      }
      assert.deepEqual(readdirSync(config.runsRoot), []);
    } finally {
      server.close();
    }
  });
});

/** env を差し替えて fn を動かし、元に戻す。process.env はプロセス全体に効くので、並行しないテストだけで使う */
async function withEnv<T>(env: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const saved = Object.keys(env).map((k) => [k, process.env[k]] as const);
  Object.assign(process.env, env);
  try {
    return await fn();
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

/** 別名の URL。dir の下に git dir があるときだけ、ローカルの bare リポジトリに読み替わる */
const ALIAS = "snpa-test://r";
function includeIfGitdir(root: string, remote: string, dir: string) {
  const included = join(root, "included.gitconfig");
  writeFileSync(included, `[url "${remote}"]\n\tinsteadOf = ${ALIAS}\n`);
  const global = join(root, "gitconfig");
  writeFileSync(global, `[includeIf "gitdir:${realpathSync(dir)}/"]\n\tpath = ${included}\n`);
  // 空の TMPDIR にして、残った一時ディレクトリを見つける
  const tmp = join(root, "tmp");
  mkdirSync(tmp);
  return { env: { GIT_CONFIG_GLOBAL: global, TMPDIR: tmp }, tmp };
}

const remoteChecks = (checks: Check[]) => [...of(checks, "cloneUrl"), ...of(checks, "push")];

describe("起動前の点検: git の設定と一時リポジトリ", () => {
  it("runsRoot の下だけに効く includeIf の認証でも、cloneUrl と push は OK。一時リポジトリは残らない", async () => {
    const { config, root } = base({}, { cloneUrl: ALIAS });
    const { env, tmp } = includeIfGitdir(root, join(root, "remote.git"), config.runsRoot);
    const checks = await withEnv(env, () => run(config));
    assert.ok(checks.every((c) => c.level === "ok"), formatChecks(checks));
    assert.deepEqual(remoteChecks(checks).map((c) => c.name), ["cloneUrl", "push"]);
    assert.deepEqual(readdirSync(config.runsRoot), []);
    assert.deepEqual(readdirSync(tmp), []);
    assert.equal(sh(root, "--git-dir", join(root, "remote.git"), "for-each-ref", "--format=%(refname)"), "refs/heads/main");
  });

  it("runsRoot が無ければ、いちばん近い親の下で git を点検し、結果は注意にする。runsRoot も一時ディレクトリも残さない", async () => {
    const s = base({}, { cloneUrl: ALIAS });
    const parent = join(s.root, "parent");
    mkdirSync(parent);
    const config = { ...s.config, runsRoot: join(parent, "missing", "runs") };
    const { env, tmp } = includeIfGitdir(s.root, join(s.root, "remote.git"), parent);
    const checks = await withEnv(env, () => run(config));
    assert.deepEqual(levels(remoteChecks(checks)), ["warn", "warn"], formatChecks(checks));
    assert.ok(checks.every((c) => c.level !== "ng"), formatChecks(checks));
    assert.ok(remoteChecks(checks).every((c) => c.detail.includes(parent)), formatChecks(checks));
    assert.deepEqual(readdirSync(parent), []);
    assert.deepEqual(readdirSync(tmp), []);
  });

  it("runsRoot が無くても、push が NG なら NG のまま、注記を付ける", async () => {
    const { config, root } = base();
    const parent = join(root, "parent");
    mkdirSync(parent);
    const missing = { ...config, runsRoot: join(parent, "missing", "runs") };
    const tmp = join(root, "tmp");
    mkdirSync(tmp);
    const global = join(root, "gitconfig");
    writeFileSync(global, `[url "/nonexistent/"]\n\tpushInsteadOf = ${config.repo.cloneUrl}\n`);
    const checks = await withEnv({ GIT_CONFIG_GLOBAL: global, TMPDIR: tmp }, () => run(missing));
    assert.deepEqual(levels(remoteChecks(checks)), ["warn", "ng"], formatChecks(checks));
    assert.match(of(checks, "push")[0]!.detail, /まだ無い/);
    assert.deepEqual(readdirSync(parent), []);
    assert.deepEqual(readdirSync(tmp), []);
  });

  it("点検用の一時リポジトリを作れなければ、cloneUrl と push は確かめず、理由を NG にする。何も残さない", async () => {
    const { config, root } = base();
    const tmp = join(root, "tmp");
    mkdirSync(tmp);
    // 読めない設定があると、git init が失敗する
    const broken = join(root, "broken.gitconfig");
    writeFileSync(broken, "[core\n");
    const checks = await withEnv({ GIT_CONFIG_GLOBAL: broken, TMPDIR: tmp }, () => run(config));
    assert.deepEqual(remoteChecks(checks), [], formatChecks(checks));
    const [c] = of(checks, "点検用の一時リポジトリ");
    assert.equal(c?.level, "ng", formatChecks(checks));
    assert.match(c!.detail, /作れません/);
    assert.deepEqual(readdirSync(config.runsRoot), []);
    assert.deepEqual(readdirSync(tmp), []);
  });

  it("cloneUrl か push が NG でも、一時リポジトリは残らない", async () => {
    const { config, root } = base();
    const tmp = join(root, "tmp");
    mkdirSync(tmp);
    // 読めるが、push はできないリモート
    const global = join(root, "gitconfig");
    writeFileSync(global, `[url "/nonexistent/"]\n\tpushInsteadOf = ${config.repo.cloneUrl}\n`);
    for (const [c, expected] of [
      [config, ["ok", "ng"]],
      [{ ...config, repo: { ...config.repo, cloneUrl: "/nonexistent/r.git" } }, ["ng"]],
      [{ ...config, repo: { ...config.repo, baseBranch: "develop" } }, ["ng"]],
    ] as const) {
      const checks = await withEnv({ GIT_CONFIG_GLOBAL: global, TMPDIR: tmp }, () => run(c));
      assert.deepEqual(levels(remoteChecks(checks)), expected, formatChecks(checks));
      assert.deepEqual(readdirSync(config.runsRoot), []);
      assert.deepEqual(readdirSync(tmp), []);
    }
  });

  it("相対パスの cloneUrl は、起動した場所から見る", async () => {
    const { config, root } = base();
    const cloneUrl = relative(process.cwd(), join(root, "remote.git"));
    const checks = await run({ ...config, repo: { ...config.repo, cloneUrl } });
    assert.deepEqual(levels(remoteChecks(checks)), ["ok", "ok"], formatChecks(checks));
  });

  it("runsRoot の下に書き込めなければ、$TMPDIR で git を点検し、何も残さない", async () => {
    const { config, root } = base({}, { cloneUrl: ALIAS });
    const file = join(root, "file");
    writeFileSync(file, "");
    const readonly = join(root, "readonly");
    mkdirSync(readonly);
    chmodSync(readonly, 0o555);
    // includeIf は root の下に効く。$TMPDIR も root の下なので、そこに作れば OK になる
    const { env, tmp } = includeIfGitdir(root, join(root, "remote.git"), root);
    for (const runsRoot of [join(file, "runs"), ...(process.getuid?.() === 0 ? [] : [readonly, join(readonly, "runs")])]) {
      const checks = await withEnv(env, () => run({ ...config, runsRoot }));
      assert.deepEqual(levels(of(checks, "runsRoot")), ["ng"], formatChecks(checks));
      assert.deepEqual(levels(remoteChecks(checks)), ["ok", "ok"], formatChecks(checks));
      assert.deepEqual(readdirSync(tmp), []);
    }
  });
});
