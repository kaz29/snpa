import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { dirname, join, resolve } from "node:path";
import { after, before, describe, it, mock } from "node:test";
import { fileURLToPath } from "node:url";
import { RunRequest, parseEventsJsonl, readStatus, writeStatusAtomic, type Status } from "@snpa/common";
import { main } from "../src/cli.js";
import { containerFlow } from "../src/container-flow.js";
import { RunFailure, type Flow, type FlowContext } from "../src/flow.js";
import { loopStartAfter, prepareRun, selectRepo } from "../src/prepare.js";
import { startFakeGitHub, type FakeGitHub } from "./fake-github.js";
import { blocker, buildFakeClaude, cleanUp, ids, noDocker, sh, tmp, track } from "./container-helpers.js";

const SPEC = "docs/spec/paging.md";
const RUN_ID = "spec-paging-a6d676";
const git = (cwd: string, ...args: string[]) => sh("git", args, cwd);

/** リモート（bare）と、人の clone を用意する */
function setup(files: Record<string, string> = {}) {
  const root = realpathSync(tmp());
  const origin = join(root, "origin.git");
  const repo = join(root, "human");
  sh("git", ["init", "-q", "--bare", "-b", "main", origin]);
  sh("git", ["init", "-q", "-b", "main", repo]);
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  };
  for (const [path, text] of Object.entries({ "README.md": "x", ...files })) put(path, text);
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "init");
  git(repo, "remote", "add", "origin", origin);
  git(repo, "push", "-q", "origin", "main");
  put(SPEC, "# ページング ##\n上限は?\n");
  const stacksDir = join(root, "stacks");
  mkdirSync(join(stacksDir, "s"), { recursive: true });
  writeFileSync(join(stacksDir, "s/stack.yaml"), JSON.stringify({ image: "alpine:3.22", test: "for f in t/*.sh; do sh $f || exit 1; done" }));
  const runsRoot = join(root, "runs");
  const dirOf = (id: string) => join(runsRoot, "o/r", id);
  const at = (id = RUN_ID) => {
    const [work, out] = [join(dirOf(id), "work"), join(dirOf(id), "out")];
    return {
      work, out,
      req: () => RunRequest.parse(JSON.parse(readFileSync(join(out, "request.json"), "utf8"))),
      status: () => readStatus(out)!,
      log: () => git(work, "log", "--reverse", "--format=%s", "origin/main..HEAD").split("\n").filter(Boolean),
      head: () => git(work, "rev-parse", "HEAD"),
      spec: () => git(work, "show", `HEAD:${SPEC}`),
    };
  };
  /** snpa run --spec を実行し、終了コードと表示を返す */
  const go = async (flow: Flow, extra: string[] = [], spec: string | null = join(repo, SPEC)) => {
    let output = "";
    const mocks = (["log", "error"] as const).map((m) => mock.method(console, m, (s: string) => void (output += `${s}\n`)));
    try {
      const args = ["run", ...(spec === null ? [] : ["--spec", spec]), "--stack", "s", "--stacks-dir", stacksDir, "--runs-root", runsRoot, "--github", "o/r", ...extra];
      return { code: await main(args, { flow }), output };
    } finally {
      for (const m of mocks) m.mock.restore();
    }
  };
  /** clone の中で snpa run --issue を実行する */
  const goIssue = async (flow: Flow, issue: string, extra: string[] = [], cwd = repo) => {
    const before = process.cwd();
    process.chdir(cwd);
    try {
      return await go(flow, ["--issue", issue, ...extra], null);
    } finally {
      process.chdir(before);
    }
  };
  return { root, origin, repo, put, stacksDir, runsRoot, at, go, goIssue };
}

const never: Flow = async () => assert.fail("実行しない");
const succeed: Flow = async () => ({ state: "succeeded" });
const commit = (ctx: FlowContext, name: string) => {
  writeFileSync(join(ctx.req.workdir, name), name);
  git(ctx.req.workdir, "add", name);
  git(ctx.req.workdir, "commit", "-qm", name);
};
const push = (ctx: FlowContext) => git(ctx.req.workdir, "push", "-q", "origin", `HEAD:refs/heads/${ctx.req.git.branch}`);
/** ループ n まで進んで失敗する */
const failAt = (n: number): Flow => async (ctx) => {
  ctx.update({ loop: { current: n, max: ctx.req.maxLoops } });
  throw new RunFailure("X", "だめ", true);
};

describe("run --spec", () => {
  it("具体例 1: 未コミットの指示書を専用の clone にコミットして始める。人の clone は変えない", async () => {
    const s = setup();
    s.put("README.md", "作業中");
    const before = [git(s.repo, "status", "--porcelain"), git(s.repo, "rev-parse", "HEAD"), git(s.repo, "for-each-ref")];
    let ran = false;
    const r = await s.go(async (ctx) => {
      ran = true;
      await ctx.phase("prod_impl", async () => ctx.emit({ type: "log", level: "warn", message: "気になる点" }));
      return { state: "succeeded" };
    });
    assert.equal(r.code, 0, r.output);
    assert.ok(ran);
    const run = s.at();
    const req = run.req();
    assert.deepEqual([req.runId, req.mode, req.loopStart, req.maxLoops, req.specPath, req.resolutions], [RUN_ID, "new", 0, 5, SPEC, []]);
    assert.deepEqual(req.issue, { title: "ページング" });
    assert.deepEqual(req.git, { baseBranch: "main", branch: `ai/${RUN_ID}`, baseSha: git(s.origin, "rev-parse", "main"), draftPr: true });
    assert.deepEqual([req.workdir, req.outputDir], [run.work, run.out]);
    assert.deepEqual(run.log(), ["docs(spec): ページング"]);
    assert.equal(git(run.work, "show", "--name-only", "--format=", "HEAD"), SPEC);
    assert.equal(git(run.work, "show", "HEAD:README.md"), "x", "人の作業中の変更は含めない");
    assert.deepEqual([git(s.repo, "status", "--porcelain"), git(s.repo, "rev-parse", "HEAD"), git(s.repo, "for-each-ref")], before);
    const { events, errors } = parseEventsJsonl(readFileSync(join(run.out, "events.jsonl"), "utf8"));
    assert.deepEqual(errors, []);
    assert.deepEqual(events.flatMap((e) => (e.type === "spec_commit" ? [[e.sha, e.files]] : [])), [[run.head(), [SPEC]]]);
    assert.match(r.output, /起点       main（[^]*\n\d\d:\d\d:\d\d [^\n]*実装[^\n]*\n\d\d:\d\d:\d\d [^\n]*気になる点\n[^]*完了しました[^]*次にすること\n[^]*snpa clean --output-dir /);
  });

  it("具体例 2・3・4: 終わり方と指示書の変更から、続ける位置を決める。人の push は取り込む", async () => {
    const s = setup();
    const run = s.at();
    const blocked = await s.go(async () => ({ state: "blocked", blockers: [{ id: "a", kind: "other", question: "上限は?", evidence: "", impact: "", options: [] }] }));
    assert.equal(blocked.code, 40);
    assert.match(blocked.output, /次にすること\n  手元の docs\/spec\/paging\.md に答えを書き足して/);

    s.put(SPEC, "# ページング\n上限は 50\n");
    const { baseSha } = run.req().git;
    assert.equal((await s.go(async (ctx) => { commit(ctx, "impl"); push(ctx); return failAt(2)(ctx); })).code, 10);
    assert.deepEqual([run.req().mode, run.req().loopStart, run.spec()], ["resume", 0, "# ページング\n上限は 50"]);
    assert.deepEqual(run.log(), ["docs(spec): ページング", "docs(spec): ページング", "impl"]);

    writeFileSync(join(run.work, "leftover"), "強制終了で残ったもの");
    const third = await s.go(async (ctx) => { ctx.update({ loop: { current: 5, max: 5 } }); return { state: "loop_exceeded" }; });
    assert.equal(third.code, 20);
    assert.equal(run.req().loopStart, 2, "指示書が同じなら、中断したループから");
    assert.match(third.output, /ループ 2 から続けます/);
    assert.equal(git(run.work, "status", "--porcelain"), "");

    const other = join(s.root, "other");
    sh("git", ["clone", "-q", "-b", run.req().git.branch, s.origin, other]);
    writeFileSync(join(other, "human"), "人の修正");
    git(other, "add", ".");
    git(other, "commit", "-qm", "人の修正");
    git(other, "push", "-q");
    assert.equal((await s.go(failAt(3))).code, 10);
    assert.deepEqual([run.req().loopStart, run.log().at(-1), run.req().git.baseSha], [0, "人の修正", baseSha]);

    s.put(SPEC, "# ページング\n上限は 10\n");
    assert.equal((await s.go(succeed)).code, 0);
    assert.equal(run.req().loopStart, 0, "失敗の後でも、指示書を直したら分析から");
    assert.equal((await s.go(succeed)).code, 0);
    assert.equal(run.log().filter((m) => m.startsWith("docs")).length, 3, "同じ指示書はコミットしない");
  });

  it("具体例 6: --name で別の run にする。--base の起点も選べる", async () => {
    const s = setup();
    git(s.repo, "push", "-q", "origin", "main:develop");
    assert.equal((await s.go(succeed)).code, 0);
    assert.equal((await s.go(succeed, ["--name", "paging-2", "--base", "develop", "--max-loops", "2"])).code, 0);
    const req = s.at("paging-2").req();
    assert.deepEqual([req.mode, req.git.branch, req.git.baseBranch, req.maxLoops], ["new", "ai/paging-2", "develop", 2]);
    const r = await s.go(never, ["--name", "paging-2", "--base", "main"]);
    assert.deepEqual([r.code, /RUN_MISMATCH.*develop/.test(r.output)], [30, true], r.output);
    s.put("b.md", "見出し無し");
    assert.match((await s.go(never, ["--name", "paging-2"], join(s.repo, "b.md"))).output, /RUN_MISMATCH.*指示書/);
  });

  it("GitHub 側でも指示書が直されていたら一度止め、次は手元の内容を使う", async () => {
    const s = setup();
    const run = s.at();
    await s.go(async (ctx) => { push(ctx); return { state: "succeeded" }; });
    const other = join(s.root, "other");
    sh("git", ["clone", "-q", "-b", run.req().git.branch, s.origin, other]);
    writeFileSync(join(other, SPEC), "GitHub 側");
    git(other, "commit", "-qam", "人の変更");
    git(other, "push", "-q");
    const r = await s.go(never);
    assert.deepEqual([r.code, /SPEC_CONFLICT/.test(r.output)], [30, true], r.output);
    s.put(SPEC, "両方を合わせた");
    assert.equal((await s.go(succeed)).code, 0);
    assert.equal(run.spec(), "両方を合わせた");

    // 分岐したら止める
    writeFileSync(join(other, "x"), "x");
    git(other, "add", ".");
    git(other, "commit", "-qm", "x");
    git(other, "push", "-q");
    assert.match((await s.go(never)).output, /BRANCH_DIVERGED/);
  });

  it("前提が欠けていれば、何も作らずに 30 で止める", async () => {
    const s = setup({ ".gitignore": "/ignored.md\n" });
    s.put("ignored.md", "x");
    s.put("empty.md", " \n");
    symlinkSync(join(s.repo, SPEC), join(s.repo, "link.md"));
    writeFileSync(join(s.root, "outside.md"), "x");
    const cases: [string[], string | undefined, RegExp][] = [
      [[], "none.md", /SPEC_INVALID.*ありません/],
      [[], "ignored.md", /SPEC_INVALID.*無視/],
      [[], "empty.md", /SPEC_INVALID.*空/],
      [[], "link.md", /SPEC_INVALID.*シンボリックリンク/],
      [[], "docs", /SPEC_INVALID.*ファイルではありません/],
      [[], "../outside.md", /SPEC_INVALID.*git リポジトリ/],
      [["--stack", "none"], undefined, /STACK_INVALID/],
      [["--name", "issue-1"], undefined, /NAME_INVALID.*オーケストレーター/],
      [["--name", "../x"], undefined, /NAME_INVALID/],
      [["--name", "a..b"], undefined, /NAME_INVALID.*ブランチ名/],
      [["--github", "o"], undefined, /GITHUB_NOT_CONFIGURED/],
      [["--github", "../r"], undefined, /GITHUB_NOT_CONFIGURED/],
      [["--max-loops", "0"], undefined, /1〜50/],
      [["--request", "x"], undefined, /usage/],
      [["--output-dir", "x"], undefined, /usage/],
    ];
    for (const [args, spec, message] of cases) {
      const r = await s.go(never, args, spec === undefined ? undefined : join(s.repo, spec));
      assert.equal(r.code, 30, r.output);
      assert.match(r.output, message);
    }
    for (const name of ["GITHUB_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"]) {
      const value = process.env[name];
      delete process.env[name];
      try {
        assert.match((await s.go(never)).output, name === "GITHUB_TOKEN" ? /GITHUB_NOT_CONFIGURED/ : /AUTH_MISSING/);
      } finally {
        process.env[name] = value;
      }
    }
    git(s.repo, "remote", "set-url", "origin", "https://user:pass1234@github.com/o/r.git");
    const leak = await s.go(never);
    assert.match(leak.output, /CREDENTIAL_IN_CLONE/);
    assert.doesNotMatch(leak.output, /pass1234/);
    assert.equal(existsSync(s.runsRoot), false);
  });

  it("リモートの状態で始められないとき: 同じブランチがある、起点が無い、つながらない", async () => {
    const s = setup();
    assert.match((await s.go(never, ["--base", "none"])).output, /BASE_MISSING.*none/);
    assert.equal(existsSync(s.at().work), false, "作りかけを使わない");
    git(s.repo, "push", "-q", "origin", `main:ai/${RUN_ID}`);
    const exists = await s.go(never);
    assert.deepEqual([exists.code, /BRANCH_EXISTS/.test(exists.output)], [30, true], exists.output);
    git(s.origin, "branch", "-D", `ai/${RUN_ID}`);
    git(s.repo, "remote", "set-url", "origin", "../none.git");
    const down = await s.go(never);
    assert.deepEqual([down.code, /CLONE_FAILED/.test(down.output)], [10, true], down.output);
    git(s.repo, "remote", "set-url", "origin", "../origin.git");
    assert.equal((await s.go(succeed)).code, 0, "相対パスの origin と、前の作りかけがあっても始められる");
  });

  it("実行中なら断る。強制終了された run は、そのループから続ける", async () => {
    const s = setup();
    await s.go(succeed);
    const { out, status, req } = s.at();
    const running = (heartbeatAt: Date): Status => ({ ...status(), state: "running", loop: { current: 3, max: 5 }, finishedAt: null, exitCode: null, heartbeatAt: heartbeatAt.toISOString() });
    writeStatusAtomic(out, running(new Date()));
    assert.match((await s.go(never)).output, /RUN_ACTIVE/);
    writeStatusAtomic(out, running(new Date(Date.now() - 180_000)));
    assert.equal((await s.go(succeed, ["--max-loops", "2"])).code, 0);
    assert.equal(req().loopStart, 2, "上限を下げたら、それに合わせる");
  });

  for (const [name, corrupt, reason] of [
    ["知らない phase がある", (text: string) => JSON.stringify({ ...JSON.parse(text), phase: "deploy" }), /phase/],
    ["JSON でない", () => "{", /status\.json/],
  ] as const) {
    it(`前回の status.json が読めなければ（${name}）、何も変えずに理由を示して失敗する`, async () => {
      const s = setup();
      const { out, work, head } = s.at();
      assert.equal((await s.go(failAt(2))).code, 10);
      const path = join(out, "status.json");
      writeFileSync(path, corrupt(readFileSync(path, "utf8")));
      // 指示書の変更も、clone の書きかけも、取り込んだり退避したりしない
      s.put(SPEC, "# ページング\n上限は 20\n");
      writeFileSync(join(work, "leftover"), "書きかけ");
      const snapshot = () => [
        readFileSync(path, "utf8"),
        readFileSync(join(out, "request.json"), "utf8"),
        head(),
        git(work, "status", "--porcelain"),
        git(work, "stash", "list"),
      ];
      const before = snapshot();

      const r = await s.go(never);
      assert.notEqual(r.code, 0, r.output);
      assert.match(r.output, /status\.json/);
      assert.match(r.output, reason);
      assert.match(r.output, /版[^]*混ざ|混ざ[^]*版/);
      assert.deepEqual(snapshot(), before);
    });
  }

  it("前回の status.json が無いか、知らない項目が増えただけなら、今までどおり続ける", async () => {
    const s = setup();
    const { out, req } = s.at();
    assert.equal((await s.go(failAt(2))).code, 10);
    const path = join(out, "status.json");
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), addedLater: 1 }));
    assert.equal((await s.go(failAt(3))).code, 10);
    assert.deepEqual([req().mode, req().loopStart], ["resume", 2]);
    rmSync(path);
    assert.equal((await s.go(succeed)).code, 0);
    assert.deepEqual([req().mode, req().loopStart], ["resume", 0]);
  });

  it("作業ブランチのリンクを通して、clone の外に書き込まない", async () => {
    const s = setup();
    const outside = join(s.root, "outside");
    mkdirSync(outside);
    await s.go(async (ctx) => {
      rmSync(join(ctx.req.workdir, "docs/spec"), { recursive: true });
      symlinkSync(outside, join(ctx.req.workdir, "docs/spec"));
      git(ctx.req.workdir, "add", "-A");
      git(ctx.req.workdir, "commit", "-qm", "link");
      return { state: "succeeded" };
    });
    assert.match((await s.go(never)).output, /SPEC_INVALID.*シンボリックリンク/);
    assert.equal(existsSync(join(outside, "paging.md")), false);
  });

  it("人の clone だけに設定された名前を引き継ぐ。日本語のファイル名でも使える", async () => {
    const s = setup();
    s.put("仕様.md", "本文だけ");
    git(s.repo, "config", "user.name", "手元の名前");
    git(s.repo, "config", "user.email", "local@example.com");
    const env = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GITHUB_TOKEN: "x", CLAUDE_CODE_OAUTH_TOKEN: "x" };
    const { req, ident } = await prepareRun({ source: { spec: join(s.repo, "仕様.md") }, stack: "s", stacksDir: s.stacksDir, maxLoops: 5, github: "o/r", runsRoot: s.runsRoot, signal: new AbortController().signal, env });
    assert.deepEqual(ident, { name: "手元の名前", email: "local@example.com" });
    assert.equal(git(req.workdir, "log", "-1", "--format=%an <%ae>|%s"), "手元の名前 <local@example.com>|docs(spec): 仕様");
    assert.match(req.runId, /^spec-[0-9a-f]{6}$/);
  });

  for (const [sig, what] of [["SIGINT", " Ctrl-C を押す"], ["SIGHUP", "端末を閉じる"]] as const) {
    it(`実プロセス: 準備中に${what}と、git も止めて 130 で終わる`, { timeout: 30_000 }, async () => {
      const s = setup();
      const server = createServer(); // 応答しないリモート
      /** つながったら呼ばれる。disconnected は、git の通信用のプロセスまで止まると終わる */
      let disconnected: Promise<unknown> | undefined;
      const connected = new Promise<void>((done) => server.once("connection", (socket) => {
        disconnected = new Promise((gone) => socket.on("error", () => {}).once("close", gone).resume());
        done();
      }));
      await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
      server.unref(); // 失敗しても、テストのプロセスが終われるようにする
      git(s.repo, "remote", "set-url", "origin", `http://127.0.0.1:${(server.address() as AddressInfo).port}/o/r.git`);
      const bin = resolve(dirname(fileURLToPath(import.meta.url)), "../bin/snpa.mjs");
      const child = spawn(process.execPath, [bin, "run", "--spec", SPEC, "--stack", "s", "--stacks-dir", s.stacksDir, "--runs-root", s.runsRoot, "--github", "o/r"], { cwd: s.repo, detached: true });
      let output = "";
      for (const stream of [child.stdout, child.stderr]) stream.on("data", (d) => (output += d));
      const closed = new Promise<number | null>((done) => child.on("close", done));
      await connected;
      process.kill(-child.pid!, sig); // 端末からの合図は、子も含めた全体に届く
      assert.equal(await closed, 130, output);
      assert.match(output, /中断しました/);
      await disconnected;
      server.close();
    });
  }

  it("loopStartAfter: 終わり方ごとの続ける位置", () => {
    const at = (state: Status["state"], changed: boolean) => loopStartAfter({ state, loop: { current: 2, max: 5 } }, changed);
    assert.equal(loopStartAfter(null, false), 0);
    for (const state of ["failed", "cancelled", "running"] as const) assert.deepEqual([at(state, false), at(state, true)], [2, 0], state);
    assert.deepEqual([at("blocked", false), at("blocked", true)], [2, 2]);
    for (const state of ["succeeded", "loop_exceeded"] as const) assert.deepEqual([at(state, false), at(state, true)], [0, 0], state);
  });

  it("selectRepo: github.com の URL だけから読む", () => {
    for (const url of ["https://github.com/o/r", "https://github.com/o/r.git", "https://github.com/o/r/", "git@github.com:o/r.git", "ssh://git@github.com/o/r.git"]) {
      assert.deepEqual(selectRepo(url), { owner: "o", repo: "r", apiBase: "https://api.github.com" }, url);
    }
    for (const url of ["https://github.com.example.com/o/r", "https://example.com/github.com/o/r", "github-work:o/r.git", "https://github.com/o", "/tmp/o/r.git"]) assert.throws(() => selectRepo(url), /--github/, url);
    assert.deepEqual(selectRepo("git@ghe.example.com:a/b.git", "a/b", "https://ghe.example.com/api/v3"), { owner: "a", repo: "b", apiBase: "https://ghe.example.com/api/v3" });
  });
});

/** GitHub の Markdown の変換 API で作った、本物の表示結果（packages/common/test/fixtures/README.md） */
const fixtures = JSON.parse(readFileSync(new URL("../../common/test/fixtures/github-body-html.json", import.meta.url), "utf8")) as { name: string; body: string; html: string }[];
const fixture = (name: string) => fixtures.find((f) => f.name === name) ?? assert.fail(`データが無い: ${name}`);

describe("run --issue", () => {
  const ISSUE_ID = "run-issue-12";
  const ISSUE_SPEC = "docs/specs/issue-12.md";
  let github: FakeGitHub;
  before(async () => { github = await startFakeGitHub(); });
  after(() => github.close());
  /** 偽の GitHub に #12 を置く */
  const prepare = (body: string | null, over: object = {}) => {
    const s = setup();
    const issue = (next: string | null, o: object = {}) => github.putIssue("r", { number: 12, body: next, ...o });
    issue(body, over);
    const run = s.at(ISSUE_ID);
    return { ...s, issue, run, spec: () => git(run.work, "show", `HEAD:${ISSUE_SPEC}`), start: (flow: Flow, extra: string[] = []) => s.goIssue(flow, "12", ["--github-api", github.apiBase, ...extra]) };
  };

  it("issue の本文を専用の clone にコミットして始める。人の clone は変えず、PR で issue を閉じられるようにする", async () => {
    const s = prepare("\r\n上限は 50\r\n", { title: "ペー\u200bジング\u{e0061}" });
    const before = [git(s.repo, "status", "--porcelain"), git(s.repo, "for-each-ref")];
    const r = await s.start(succeed);
    assert.equal(r.code, 0, r.output);
    const req = s.run.req();
    assert.deepEqual([req.runId, req.git.branch, req.specPath, req.mode], [ISSUE_ID, `ai/${ISSUE_ID}`, ISSUE_SPEC, "new"]);
    assert.deepEqual(req.issue, { id: "12", title: "ページング" });
    assert.equal(s.spec(), "上限は 50");
    assert.deepEqual(s.run.log(), ["docs(spec): ページング (#12)"]);
    assert.deepEqual([git(s.repo, "status", "--porcelain"), git(s.repo, "for-each-ref")], before);
    assert.match(r.output, /issue #12 の本文を直して/);
  });

  it("山括弧の表記がすべてコードとして表示されていれば、本文のまま始める", async () => {
    for (const name of ["インラインコードの引数", "コードブロックの中", "mermaid の改行タグ", "コードブロックの中の参照定義"]) {
      const { body, html } = fixture(name);
      const s = prepare(body, { body_html: html });
      const r = await s.start(succeed);
      assert.equal(r.code, 0, r.output);
      assert.equal(s.spec(), body);
    }
  });

  it("表示結果が無ければ、何も作らずに取得の失敗にする", async () => {
    const s = prepare(fixture("インラインコードの引数").body);
    const r = await s.start(never);
    assert.deepEqual([r.code, /ISSUE_FETCH_FAILED/.test(r.output)], [10, true], r.output);
    assert.equal(existsSync(s.runsRoot), false);
  });

  it("質問で止まったら、本文を直して打ち直すと続きから動く。--name で別の run にできる", async () => {
    const s = prepare("上限は?");
    const blocked = await s.start(async () => ({ state: "blocked", blockers: [{ id: "a", kind: "other", question: "上限は?", evidence: "", impact: "", options: [] }] }));
    assert.equal(blocked.code, 40);
    assert.match(blocked.output, /次にすること\n  issue #12 の本文に答えを書き足して、同じコマンド/);
    s.issue("上限は 50");
    assert.equal((await s.start(failAt(2))).code, 10);
    assert.deepEqual([s.run.req().mode, s.run.req().loopStart, s.spec()], ["resume", 0, "上限は 50"]);
    assert.equal((await s.start(succeed)).code, 0);
    assert.equal(s.run.req().loopStart, 2, "本文が同じなら、中断したループから");
    assert.equal(s.run.log().length, 2, "変わらなければコミットしない");
    assert.equal((await s.start(succeed, ["--name", "again"])).code, 0);
    assert.equal(s.at("again").req().git.branch, "ai/again");
  });

  it("ブランチの指示書が別に直されていたら一度止め、次は issue の本文を使う", async () => {
    const s = prepare("最初");
    await s.start(async (ctx) => { push(ctx); return { state: "succeeded" }; });
    const other = join(s.root, "other");
    sh("git", ["clone", "-q", "-b", `ai/${ISSUE_ID}`, s.origin, other]);
    writeFileSync(join(other, ISSUE_SPEC), "GitHub 側");
    git(other, "commit", "-qam", "人の変更");
    git(other, "push", "-q");
    const r = await s.start(never);
    assert.deepEqual([r.code, /SPEC_CONFLICT.*issue #12 の本文に取り込んで/.test(r.output)], [30, true], r.output);
    assert.equal((await s.start(succeed)).code, 0);
    assert.equal(s.spec(), "最初");
  });

  it("使えない issue なら、何も作らずに理由を示して止める", async () => {
    const s = prepare("");
    const cases: [body: string | null, over: object, message: RegExp][] = [
      [null, {}, /ISSUE_INVALID.*本文が空/],
      [" \n", {}, /ISSUE_INVALID.*本文が空/],
      ["a\n<!-- 説明 -->", { body_html: '<p dir="auto">a</p>' }, /ISSUE_INVALID.*2 行目.*HTML.*--spec/s],
      ["a\n\n[//]: # (b)", { body_html: '<p dir="auto">a</p>' }, /ISSUE_INVALID(?=.*参照定義)(?=.*3 行目)/s],
      ["a\n<!--\nspec: docs/a.md\n-->", { body_html: '<p dir="auto">a</p>' }, /ISSUE_INVALID.*2 行目.*HTML/s],
      ["`<code>`", {}, /ISSUE_INVALID.*Markdown/s], // 表示結果を見なくても止めると決まる
      ["`<a>` &lt;", {}, /ISSUE_INVALID/],
      ["spec: docs/a.md", {}, /ISSUE_INVALID.*--spec docs\/a\.md/],
      ["spec: a b", {}, /ISSUE_INVALID.*spec:/],
      ["x", { pull_request: {} }, /ISSUE_INVALID.*PR/],
      ["x", { state: "closed" }, /ISSUE_INVALID.*閉じ/],
      ["x", { number: 13 }, /ISSUE_INVALID.*移され/], // 別の番号が返る
    ];
    for (const [body, over, message] of cases) {
      if ("number" in over) github.fail("GET", "r/issues", { status: 200, message: "", headers: {} });
      else s.issue(body, over);
      const r = await s.start(never);
      assert.equal(r.code, 30, r.output);
      assert.match(r.output, message);
    }
    s.issue("x");
    for (const [issue, extra, message, cwd] of [
      ["0", [], /--issue/], ["#12", [], /--issue/], ["1.5", [], /--issue/],
      ["99", [], /ISSUE_INVALID.*Issues の読み取り/s],
      ["12", ["--spec", "x.md"], /usage/], ["12", ["--request", "x"], /usage/],
      ["12", [], /REPO_NOT_FOUND.*clone の中/s, s.root],
    ] as [string, string[], RegExp, string?][]) {
      const r = await s.goIssue(never, issue, ["--github-api", github.apiBase, ...extra], cwd);
      assert.equal(r.code, 30, r.output);
      assert.match(r.output, message);
    }
    for (const reply of [{ status: 502, message: "x" }, { status: 403, message: "x", headers: { "retry-after": "1" } }]) {
      github.fail("GET", "r/issues", reply);
      const r = await s.start(never);
      assert.deepEqual([r.code, /ISSUE_FETCH_FAILED/.test(r.output)], [10, true], r.output);
    }
    assert.match((await s.goIssue(never, "12", ["--github-api", "http://127.0.0.1:9"])).output, /ISSUE_FETCH_FAILED/);
    assert.equal(existsSync(s.runsRoot), false);
  });
});

describe("run --spec（偽の Claude と実際の Docker）", { skip: noDocker }, () => {
  let github: FakeGitHub;
  before(async () => { github = await startFakeGitHub(); });
  after(() => github.close());
  after(cleanUp);

  it("具体例 1・2・5: 不明点で止まり、答えを書いて打ち直すと Draft PR ができる。その後の変更は同じ PR に積む", async () => {
    const s = setup({ "t/base.sh": "true" });
    const image = buildFakeClaude();
    let n = 0;
    /** 専用の clone ができてから、偽の Claude の台本を置く */
    const flow = (steps: [run: string, out: object][]): Flow => (ctx) => {
      const { workdir, outputDir } = ctx.req;
      track(outputDir, workdir);
      writeFileSync(join(workdir, ".git/info/exclude"), "/got-*\n/fake*\n");
      for (const [run, out] of steps) {
        writeFileSync(join(workdir, `fake-${++n}.out`), JSON.stringify({ is_error: false, structured_output: out }));
        writeFileSync(join(workdir, `fake-${n}.sh`), `cd /work\n${run}\ncat /work/fake-${n}.out\n`);
      }
      return containerFlow({ stacksDir: s.stacksDir, onLine: () => {}, prepareImage: async () => image })(ctx);
    };
    const impl = (name: string): [string, object][] => [
      ["", { blockers: [] }], [`echo true > t/${name}.sh`, { summary: "t", blockers: [] }], [`touch ${name}`, { summary: "i", blockers: [] }],
      ["", { summary: "レビュー", findings: [], blockers: [] }],
    ];
    const run = s.at();
    const api = ["--github-api", github.apiBase];
    const remoteHead = () => git(s.origin, "rev-parse", `ai/${RUN_ID}`);

    const first = await s.go(flow([["", { blockers: [blocker] }]]), api);
    assert.equal(first.code, 40, first.output);
    assert.equal(remoteHead(), run.head(), "指示書のコミットも push する");
    assert.equal(github.pulls("r").length, 0);

    s.put(SPEC, "# ページング\n上限は 50\n");
    const second = await s.go(flow(impl("a")), api);
    assert.equal(second.code, 0, second.output);
    const [pull] = github.pulls("r");
    assert.deepEqual([pull!.title, pull!.draft, pull!.base, pull!.head.ref], ["ページング", true, "main", `ai/${RUN_ID}`]);
    assert.doesNotMatch(pull!.body, /Closes/);
    assert.deepEqual(run.log(), ["docs(spec): ページング", "docs(spec): ページング", "test: ページング", "feat: ページング"]);
    assert.equal(second.output.match(/^\d\d:\d\d:\d\d [^\n]*テスト: (成功|失敗)/gm)?.length, 3, "始める前、テストの後、実装の後。1 回につき 1 行");
    assert.doesNotMatch(second.output, /  test: (成功|失敗)/);
    assert.match(second.output, /PR を作りました: https[^]*PR         https/);

    s.put(SPEC, "# ページング\n上限は 100\n");
    const third = await s.go(flow(impl("b")), api);
    assert.equal(third.code, 0, third.output);
    assert.deepEqual([github.pulls("r").length, run.log().length, remoteHead()], [1, 7, run.head()]);
    assert.deepEqual(ids(track(run.out, run.work), "ps"), []);

    // issue の本文からでも、同じ流れで PR ができる
    github.putIssue("r", { number: 12, title: "並び順", body: "新しい順" });
    n = 0; // 偽の Claude は、clone ごとに数え直す
    const fromIssue = await s.goIssue(flow(impl("c")), "12", api);
    assert.equal(fromIssue.code, 0, fromIssue.output);
    const made = github.pulls("r")[1]!;
    assert.deepEqual([made.title, made.draft, made.head.ref], ["並び順 (#12)", true, "ai/run-issue-12"]);
    assert.match(made.body, /^Closes #12\n/);
    assert.equal(git(s.origin, "show", "ai/run-issue-12:docs/specs/issue-12.md"), "新しい順");
  });
});
