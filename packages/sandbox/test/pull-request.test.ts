import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { RunRequest } from "@snpa/common";
import type { RunFailure } from "../src/flow.js";
import { earlyPullRequestText, ensurePullRequest, pullRequestText, selectGitHub, type PullRequestInput } from "../src/pull-request.js";
import { startFakeGitHub, type FakeGitHub } from "./fake-github.js";

const input = { title: "題名 (#1)", body: "本文", branch: "ai/issue-1", baseBranch: "develop", draft: true };
const { signal } = new AbortController();
const failsWith = (code: string, retryable: boolean, message = /./) => (e: unknown) => {
  const f = e as RunFailure;
  assert.deepEqual([f.code, f.retryable], [code, retryable], f.message);
  assert.match(f.message, message);
  return true;
};

describe("ensurePullRequest", () => {
  let github: FakeGitHub;
  before(async () => { github = await startFakeGitHub(); });
  after(() => github.close());
  const ensure = (repo: string, warnings: string[] = [], over: Partial<PullRequestInput> = {}) =>
    ensurePullRequest({ owner: "o", repo, apiBase: `${github.apiBase}/`, token: "tok" }, { ...input, ...over }, signal, (m) => warnings.push(m));

  it("無ければ Draft で作り、開いていれば内容を変えずに使い回す。閉じた PR は使わない", async () => {
    const first = await ensure("a");
    assert.deepEqual(first, { number: 7, url: "https://github.com/o/a/pull/7", created: true });
    const pull = github.pulls("a")[0]!;
    assert.deepEqual([pull.title, pull.body, pull.base, pull.draft, pull.head.ref], ["題名 (#1)", "本文", "develop", true, "ai/issue-1"]);
    assert.deepEqual(github.requests("a")[0], { repo: "a", method: "GET", auth: "Bearer tok", query: "?state=open&head=o:ai/issue-1" });
    pull.title = "人が直した";
    assert.deepEqual(await ensure("a"), { ...first, created: false });
    assert.equal(pull.title, "人が直した");
    pull.state = "closed";
    assert.deepEqual([(await ensure("a")).number, github.pulls("a").length], [8, 2]);
  });

  it("Draft に対応していなければ、警告して普通の PR を作る", async () => {
    github.fail("POST", "b", { status: 422, message: "Draft pull requests are not supported in this repository." });
    const warnings: string[] = [];
    assert.equal((await ensure("b", warnings)).created, true);
    assert.deepEqual([github.pulls("b")[0]!.draft, warnings.length], [false, 1]);
  });

  it("承認の前に開いた PR は、承認されたら仮の行だけを置き換える。人が直したところは残す", async () => {
    const issue = { id: "1", title: "題名" };
    const early = earlyPullRequestText(issue);
    assert.match(early.body, /^Closes #1\n\n実装中です。[^\n]*\n$/);
    const final = pullRequestText(issue, { loop: 1, summary: "$& よい", findings: [] }, "abc feat: x");
    const first = await ensure("d", [], early);
    const pull = github.pulls("d")[0]!;
    await ensure("d", [], early);
    assert.equal(pull.body, early.body, "承認の前は変えない");
    pull.title = "人の題名";
    pull.body = `人のメモ\r\n${early.body.replaceAll("\n", "\r\n")}`;
    assert.deepEqual(await ensure("d", [], final), { ...first, created: false });
    assert.deepEqual([pull.title, pull.body], ["人の題名", `人のメモ\r\nCloses #1\r\n\r\n${final.details}\r\n`]);
    await ensure("d", [], pullRequestText(issue, { loop: 1, summary: "2 回目", findings: [] }, ""));
    assert.doesNotMatch(pull.body, /2 回目/);

    pull.body = early.body;
    github.fail("PATCH", "d", { status: 502, message: "落ちている" }, { status: 422, message: "body is too long" });
    await assert.rejects(ensure("d", [], final), failsWith("PR_FAILED", true));
    const warnings: string[] = [];
    await ensure("d", warnings, final);
    assert.deepEqual([pull.body, warnings.length], [early.body, 1], "直らない失敗なら、警告して続ける");
  });

  it("承認の前は、Draft に対応していなければ PR を作らない", async () => {
    github.fail("POST", "e", { status: 422, message: "Draft pull requests are not supported in this repository." });
    await assert.rejects(ensure("e", [], { draftOnly: true }), failsWith("PR_FAILED", false));
    assert.equal(github.pulls("e").length, 0);
  });

  it("5xx・回数の制限・通信の失敗だけを、再試行できる失敗にする", async () => {
    const cases: [number, string, Record<string, string> | undefined, string, boolean][] = [
      [502, "Bad Gateway", undefined, "PR_FAILED", true],
      [429, "slow down", undefined, "PR_FAILED", true],
      [403, "secondary rate limit", { "retry-after": "60" }, "PR_FAILED", true],
      [403, "API rate limit exceeded", { "x-ratelimit-remaining": "0" }, "PR_FAILED", true],
      [422, "A pull request already exists for o:ai/issue-1.", undefined, "PR_FAILED", true],
      [422, "Validation Failed", undefined, "PR_FAILED", false],
      [422, "No commits between develop and ai/issue-1", undefined, "NO_CHANGES", false],
    ];
    for (const [status, message, headers, code, retryable] of cases) {
      github.fail("POST", "c", { status, message, headers });
      await assert.rejects(ensure("c"), failsWith(code, retryable, new RegExp(message)));
    }
    github.fail("GET", "c", { status: 403, message: "Resource not accessible" });
    await assert.rejects(ensure("c"), failsWith("PR_FAILED", false, /書き込み権限/));
    github.fail("POST", "c", { status: 422, message: "not all refs are readable" });
    await assert.rejects(ensure("c"), failsWith("PR_FAILED", false, /Contents の読み取り権限/));
    assert.equal(github.pulls("c").length, 0);
    await assert.rejects(
      ensurePullRequest({ owner: "o", repo: "c", apiBase: "http://127.0.0.1:1", token: "tok" }, input, signal, () => {}),
      failsWith("PR_FAILED", true),
    );
  });
});

describe("pullRequestText", () => {
  const issue = { id: "12", title: " 上限を\n付ける " };
  const must = { severity: "must" as const, file: "a.ts", line: 1, problem: "必須", suggestion: "" };

  it("AI の文はコードブロックに入れ、中の ``` では閉じない", () => {
    const summary = "よい\n```\n@someone Closes #5\n````";
    const { title, body } = pullRequestText(issue, { loop: 1, summary, findings: [must, { ...must, severity: "should", problem: "名前", suggestion: "変える" }] }, "abc test: x\n");
    assert.equal(title, "上限を 付ける (#12)");
    assert.equal(pullRequestText({ id: "12", title: "Fix #7" }, { loop: 1, summary, findings: [] }, "").title, "Fix # 7 (#12)", "squash すると、題名がコミットに入る");
    assert.equal(body, `Closes #12\n\n## レビューの要約\n\`\`\`\`\`text\n${summary}\n\`\`\`\`\`\n\n## 直すかを人が決める指摘\n\`\`\`text\n- a.ts:1: 名前\n  案: 変える\n\`\`\`\n\n## コミット\n\`\`\`text\nabc test: x\n\`\`\`\n`);
  });

  it("issue 番号が無ければ、題名にも本文にも番号を書かない", () => {
    const { title, body } = pullRequestText({ title: "上限を付ける" }, { loop: 1, summary: "よい", findings: [] }, "abc test: x");
    assert.equal(title, "上限を付ける");
    assert.match(body, /^## レビューの要約\n/);
    assert.doesNotMatch(body, /Closes|#undefined/);
  });

  it("長くても GitHub の上限に収める", () => {
    const long = "あ".repeat(70_000);
    const { title, body } = pullRequestText({ id: "1", title: long }, { loop: 1, summary: long, findings: [{ ...must, severity: "should", problem: long }] }, long);
    assert.ok(title.length <= 256 && title.endsWith(" (#1)"));
    assert.ok(body.length <= 65_536);
    assert.equal(body.match(/（長いので省略）\n```/g)!.length, 3);
  });
});

describe("selectGitHub", () => {
  it("github かトークンが無ければ、足りないものを示して止める", () => {
    const base = { schemaVersion: 1, runId: "r", issue: { id: "1", title: "t" }, specPath: "s", stack: "s", maxLoops: 1, outputDir: "o", workdir: "w", git: { branch: "b", baseSha: "a1b2c3d" } };
    const req = RunRequest.parse({ ...base, github: { owner: "o", repo: "r" } });
    assert.deepEqual(selectGitHub(req, { GITHUB_TOKEN: "t" }), { owner: "o", repo: "r", apiBase: "https://api.github.com", token: "t" });
    assert.throws(() => selectGitHub(req, {}), failsWith("GITHUB_NOT_CONFIGURED", false, /GITHUB_TOKEN/));
    assert.throws(() => selectGitHub(RunRequest.parse(base), { GITHUB_TOKEN: "t" }), failsWith("GITHUB_NOT_CONFIGURED", false, /request の github/));
  });
});
