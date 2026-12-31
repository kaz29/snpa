import assert from "node:assert/strict";
import fs, { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { GitHubTracker, nextLink } from "../src/adapters/github.js";
import { Config } from "../src/orchestrator/config.js";
import { TrackerPermissionError } from "../src/orchestrator/ports.js";
import { isSafeSpecPath, parseDependencies, resolveSpecFile } from "../src/orchestrator/orchestrator.js";
import { renderSpecAddendum } from "../src/orchestrator/proposal.js";
import { LegacyStateError, assertNoLegacyStates, listRunIds } from "../src/orchestrator/state.js";
import type { Blocker } from "@snpa/common";

const blockers: Blocker[] = [
  { id: "b1", kind: "spec_ambiguity", question: "上限は？", evidence: "節3", impact: "境界値", options: [{ label: "100", description: "既存と同じ" }] },
  { id: "b2", kind: "missing_info", question: "認証方式は？", evidence: "", impact: "", options: [] },
];

describe("仕様への追記", () => {
  it("仕様への追記に承認者と回答が入る", () => {
    const t = renderSpecAddendum({ issueNumber: 7, approvedBy: "kaz29", items: [{ blocker: blockers[0]!, answer: "最大100" }] });
    assert.match(t, /Issue #7 \/ 承認: kaz29/);
    assert.match(t, /### b1: 上限は？/);
    assert.match(t, /最大100/);
  });
  it("質問から、承認した人に見えない文字を除く", () => {
    const blocker = { ...blockers[0]!, question: "\x1b[8m上限\u200bは？\r\u{e0151}\n続き" };
    assert.match(renderSpecAddendum({ issueNumber: 7, approvedBy: "kaz29", items: [{ blocker, answer: "100" }] }), /^### b1: 上限は？$/m);
  });
});

describe("issue本文の解釈", () => {
  it("依存", () => {
    assert.deepEqual(parseDependencies("Blocked by #3\nblocked by #12"), [3, 12]);
    assert.deepEqual(parseDependencies("blocked by #3\nBlocked by #12\nblocked by #3"), [3, 12]); // 重複は除く
  });
});

describe("設定: repo.baseBranch（K1）", () => {
  const parse = (repo: Record<string, unknown>) =>
    Config.safeParse({ repo: { owner: "o", name: "r", cloneUrl: "/r.git", ...repo }, runsRoot: "runs", sandbox: { cli: ["x"] } });

  it("省略時は main、空文字は拒否する", () => {
    assert.equal(parse({}).data?.repo.baseBranch, "main");
    assert.equal(parse({ baseBranch: "develop" }).data?.repo.baseBranch, "develop");
    assert.equal(parse({ baseBranch: "" }).success, false);
  });
});

describe("設定: RunRequest に渡す項目の検証（#113）", () => {
  const parse = ({ repo, ...over }: Record<string, unknown> = {}) =>
    Config.safeParse({ repo: { owner: "o", name: "r", cloneUrl: "/r.git", ...(repo as object) }, runsRoot: "runs", sandbox: { cli: ["x"] }, ...over });
  const badPaths = (over: Record<string, unknown>) => parse(over).error?.issues.map((i) => i.path.join(".")) ?? [];

  it("省略時の値は変わらず、契約の範囲に収まる値は受け付ける", () => {
    const { data } = parse();
    assert.deepEqual([data?.maxLoops, data?.repo.apiBase, data?.defaultStack], [5, "https://api.github.com", undefined]);
    for (const maxLoops of [1, 50]) assert.equal(parse({ maxLoops }).data?.maxLoops, maxLoops);
    assert.equal(parse({ repo: { apiBase: "https://ghe.example.com/api/v3" } }).data?.repo.apiBase, "https://ghe.example.com/api/v3");
  });
  for (const [path, over] of [
    ["maxLoops", { maxLoops: 60 }],
    ["maxLoops", { maxLoops: 51 }],
    ["maxLoops", { maxLoops: 0 }],
    ["repo.apiBase", { repo: { apiBase: "api.github.com" } }],
    ["repo.apiBase", { repo: { apiBase: "" } }],
    ["repo.owner", { repo: { owner: "" } }],
    ["repo.name", { repo: { name: "" } }],
    ["defaultStack", { defaultStack: "" }],
  ] as const) {
    it(`契約に合わない値は拒否する: ${JSON.stringify(over)}`, () => assert.deepEqual(badPaths(over), [path]));
  }
});

describe("設定: approvers の廃止", () => {
  const base = { repo: { owner: "o", name: "r", cloneUrl: "/r.git" }, runsRoot: "runs", sandbox: { cli: ["x"] } };
  it("残っていれば、理由を示してエラーにする", () => {
    assert.equal(Config.safeParse(base).success, true);
    for (const approvers of [["kaz29"], []]) {
      const r = Config.safeParse({ ...base, approvers });
      assert.match(r.error!.issues[0]!.message, /approvers は廃止/);
    }
  });
});

describe("旧 state の検出", () => {
  it("処理中の run をすべて示し、壊れた state や終わった run とは区別する", () => {
    const root = mkdtempSync(join(tmpdir(), "legacy-"));
    const put = (name: string, text: string) => {
      mkdirSync(join(root, name));
      writeFileSync(join(root, name, "state.json"), text);
    };
    put("issue-1", JSON.stringify({ status: "done", proposalCommentId: "1", blockers: [] }));
    put("issue-2", "{ broken");
    mkdirSync(join(root, "issue-3"));
    assertNoLegacyStates(root);
    assertNoLegacyStates(join(root, "missing"));
    put("issue-4", JSON.stringify({ status: "awaiting_approval" }));
    put("issue-5", JSON.stringify({ status: "done", pendingEscalation: "x" }));
    assert.throws(() => assertNoLegacyStates(root), (e: Error) => {
      assert.ok(e instanceof LegacyStateError);
      assert.deepEqual(e.runs.map((r) => r.runId).sort(), ["issue-4", "issue-5"]);
      assert.match(e.message, /issue-4: .*awaiting_approval/);
      assert.match(e.message, /issue-5: .*pendingEscalation/);
      return true;
    });
  });
});

describe("run の一覧", () => {
  it("確かめた直後に runsRoot が消えても、例外にせず空の一覧を返す", (t) => {
    const gone = join(mkdtempSync(join(tmpdir(), "runs-gone-")), "runs");
    // 確かめたときには、まだあったことにする
    const exists = t.mock.method(fs, "existsSync", () => true);
    syncBuiltinESMExports();
    try {
      assert.deepEqual(listRunIds(gone), []);
    } finally {
      exists.mock.restore();
      syncBuiltinESMExports();
    }
  });

  it("runsRoot を読めないほかの理由は、空の一覧にせず例外にする", () => {
    const file = join(mkdtempSync(join(tmpdir(), "runs-file-")), "runs");
    writeFileSync(file, "");
    assert.throws(() => listRunIds(file), { code: "ENOTDIR" });
  });
});

describe("spec パスの検証（K9）", () => {
  it("リポジトリ内の相対パスだけを受け付ける", () => {
    for (const ok of ["docs/a.md", "./docs/a.md", "docs/../a.md", "a.md", "docs/.github/x.md"]) assert.ok(isSafeSpecPath(ok), ok);
    for (const ng of ["", "../a.md", "docs/../../a.md", "/etc/passwd", "C:/x.md", ".git/config", "docs/../.git/hooks/pre-commit", ".GIT/config", "a\0b"])
      assert.ok(!isSafeSpecPath(ng), ng);
  });

  it("シンボリックリンクで外に出るものは拒否する", () => {
    const root = mkdtempSync(join(tmpdir(), "spec-"));
    const wd = join(root, "work");
    const outside = join(root, "outside");
    mkdirSync(join(wd, "docs"), { recursive: true });
    mkdirSync(outside);
    writeFileSync(join(wd, "docs/a.md"), "x");
    writeFileSync(join(outside, "secret"), "s");
    symlinkSync(join(outside, "secret"), join(wd, "docs/link.md"));
    symlinkSync(join(outside, "missing"), join(wd, "docs/dangling.md")); // リンク切れ（書き込むと外に作られる）
    symlinkSync(outside, join(wd, "linkdir"));
    symlinkSync(join(wd, "docs/a.md"), join(wd, "docs/inner.md")); // 中を指すリンクは可

    assert.equal(resolveSpecFile(wd, "docs/a.md"), join(wd, "docs/a.md"));
    assert.equal(resolveSpecFile(wd, "docs/new/b.md"), join(wd, "docs/new/b.md")); // 未作成でも中なら可
    assert.equal(resolveSpecFile(wd, "docs/inner.md"), join(wd, "docs/inner.md"));
    assert.equal(resolveSpecFile(wd, "docs/link.md"), null);
    assert.equal(resolveSpecFile(wd, "docs/dangling.md"), null);
    assert.equal(resolveSpecFile(wd, "linkdir/secret"), null);
    assert.equal(resolveSpecFile(wd, "linkdir/new.md"), null);
    assert.equal(resolveSpecFile(wd, "../outside/secret"), null);
  });
});

describe("GitHubTracker（fetchをモック）", () => {
  const calls: { method: string; url: string; body?: string }[] = [];
  const mk = (responses: Record<string, unknown>) =>
    new GitHubTracker({
      owner: "o",
      repo: "r",
      token: "t",
      fetch: (async (url: string, init: RequestInit) => {
        calls.push({ method: init.method ?? "GET", url, body: init.body as string | undefined });
        const key = `${init.method} ${new URL(url).pathname}`;
        const res = responses[key];
        if (res === 404) return new Response("nf", { status: 404 });
        return new Response(JSON.stringify(res ?? {}), { status: 200 });
      }) as typeof fetch,
    });

  it("listByLabel はPRと、題名の見えない文字を除き、ラベルをエンコードする", async () => {
    const t = mk({
      "GET /repos/o/r/issues": [
        { number: 1, title: "a\u200b\u{e0061}b", body: null, html_url: "u1", state: "open", labels: [{ name: "ai:ready" }] },
        { number: 2, title: "pr", body: "", html_url: "u2", state: "open", labels: [], pull_request: {} },
      ],
    });
    const items = await t.listByLabel("ai:ready");
    assert.deepEqual(items.map((i) => i.number), [1]);
    assert.deepEqual([items[0]!.title, items[0]!.body], ["ab", ""]);
    assert.match(calls.at(-1)!.url, /labels=ai%3Aready/);
  });

  it("getIssue は本文と表示結果を 1 回の要求で読み、一覧では表示結果を読まない", async () => {
    const gh = { number: 1, title: "a", body: "`<a>`", html_url: "u1", state: "open", labels: [] };
    const sent: { path: string; accept: string | null }[] = [];
    const f = (async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname;
      const accept = new Headers(init.headers).get("accept");
      sent.push({ path, accept });
      // GitHub は、full の指定があるときだけ body_html を返す
      const html: Record<string, object> = { "1": { body_html: "<p><code>&lt;a&gt;</code></p>" }, "2": { body_html: "" }, "3": {} };
      const one = (n: string) => ({ ...gh, number: Number(n), ...(accept === "application/vnd.github.full+json" ? html[n] : {}) });
      const n = /\/issues\/(\d+)$/.exec(path)?.[1];
      return Response.json(n ? one(n) : [one("1")]);
    }) as typeof fetch;
    const t = new GitHubTracker({ owner: "o", repo: "r", token: "t", fetch: f });
    const issue = await t.getIssue("1");
    assert.deepEqual([issue.body, issue.bodyHtml], ["`<a>`", "<p><code>&lt;a&gt;</code></p>"]);
    assert.deepEqual(sent, [{ path: "/repos/o/r/issues/1", accept: "application/vnd.github.full+json" }]);
    assert.equal((await t.getIssue("2")).bodyHtml, "", "空の表示結果は、取れた結果");
    assert.equal((await t.getIssue("3")).bodyHtml, undefined);
    sent.length = 0;
    assert.equal((await t.listByLabel("ai:ready"))[0]!.bodyHtml, undefined);
    assert.deepEqual(sent.map((s) => s.accept), ["application/vnd.github+json"]);
  });

  it("getIssue は閉じた時刻を返す。開いていれば null", async () => {
    const gh = { number: 1, title: "a", body: "", html_url: "u1", labels: [] };
    const t = mk({
      "GET /repos/o/r/issues/1": { ...gh, state: "closed", closed_at: "2026-12-26T12:00:00Z" },
      "GET /repos/o/r/issues/2": { ...gh, number: 2, state: "open", closed_at: null },
    });
    assert.equal((await t.getIssue("1")).closedAt, "2026-12-26T12:00:00Z");
    assert.equal((await t.getIssue("2")).closedAt, null);
  });

  it("setLabels は無いラベルの404を無視して追加する", async () => {
    const t = mk({ "DELETE /repos/o/r/issues/1/labels/ai%3Aready": 404 });
    await t.setLabels("1", { remove: ["ai:ready"], add: ["ai:running"] });
    const last = calls.at(-1)!;
    assert.equal(last.method, "POST");
    assert.equal(last.body, JSON.stringify({ labels: ["ai:running"] }));
  });

  const labeled = (name: string, created_at: string) => ({ event: "labeled", label: { name }, created_at });

  it("labeledAt は最後に付いた時刻を返す。付いた記録が無ければ null", async () => {
    const t = mk({
      "GET /repos/o/r/issues/1/events": [
        labeled("ai:ready", "2026-12-26T10:00:00Z"),
        { event: "unlabeled", label: { name: "ai:ready" }, created_at: "2026-12-26T11:00:00Z" },
        labeled("ai:ready", "2026-12-26T12:00:00Z"),
        labeled("ai:running", "2026-12-26T13:00:00Z"),
      ],
    });
    assert.equal(await t.labeledAt("1", "ai:ready"), "2026-12-26T12:00:00.000Z");
    assert.equal(await t.labeledAt("1", "ai:review"), null);
  });

  it("readBody は、本文、最後の編集、ラベルが最後に付いた時刻を、GraphQL の 1 回の要求で読む", async () => {
    const event = (name: string | null, createdAt: string) => ({ createdAt, label: name && { name } });
    const issue = {
      body: "本文", lastEditedAt: "2026-12-26T11:00:00Z",
      timelineItems: { nodes: [event("ai:ready", "2026-12-26T10:00:00Z"), event("ai:ready", "2026-12-26T12:00:00Z"), event(null, "2026-12-26T12:30:00Z"), event("bug", "2026-12-26T13:00:00Z")] },
    };
    const before = calls.length;
    const ok = mk({ "POST /graphql": { data: { repository: { issue } } } });
    assert.deepEqual(await ok.readBody("7", "ai:ready"), { body: "本文", editedAt: "2026-12-26T11:00:00Z", labeledAt: "2026-12-26T12:00:00Z" });
    assert.equal(calls.length, before + 1);
    assert.equal(calls.at(-1)!.url, "https://api.github.com/graphql");
    assert.deepEqual(JSON.parse(calls.at(-1)!.body!).variables, { owner: "o", repo: "r", number: 7 });
    assert.equal((await ok.readBody("7", "ai:other")).labeledAt, null);
  });

  it("readBody は、200 で返る GraphQL のエラーや、形の違う応答を失敗にする", async () => {
    await assert.rejects(mk({ "POST /graphql": { data: { repository: null }, errors: [{ message: "Resource not accessible" }] } }).readBody("7", "x"), /Resource not accessible/);
    for (const data of [undefined, { repository: null }, { repository: { issue: null } }]) await assert.rejects(mk({ "POST /graphql": { data } }).readBody("7", "x"), /GraphQL/);
  });

  it("GraphQL の URL は、GitHub Enterprise Server では /api/graphql", async () => {
    const urls: string[] = [];
    const f = (async (url: string) => (urls.push(url), Response.json({ data: { repository: { id: "x" } } }))) as unknown as typeof fetch;
    await new GitHubTracker({ owner: "o", repo: "r", token: "t", apiBase: "https://ghe.example/api/v3/", fetch: f }).readGraphql();
    assert.deepEqual(urls, ["https://ghe.example/api/graphql"]);
  });

  it("labeledAt は時計の大きなずれを Date ヘッダーで補正し、小さなずれはそのままにする", async () => {
    const ask = async (skewMs: number) => {
      const f = (async () =>
        new Response(JSON.stringify([labeled("ai:ready", "2026-12-26T12:00:00Z")]), {
          status: 200,
          headers: { date: new Date(Date.now() - skewMs).toUTCString() },
        })) as unknown as typeof fetch;
      const at = await new GitHubTracker({ owner: "o", repo: "r", token: "t", fetch: f }).labeledAt("1", "ai:ready");
      return Date.parse(at!) - Date.parse("2026-12-26T12:00:00Z");
    };
    assert.equal(await ask(1_000), 0);
    const corrected = await ask(600_000); // このマシンが 10 分進んでいる
    assert.ok(corrected >= 600_000 && corrected < 605_000, String(corrected));
  });

  it("rate limit に達したら、GitHub が示す時刻まで要求を送らない", async () => {
    const at = Date.parse("2026-12-28T12:00:00Z");
    const date = new Date(at - 600_000).toUTCString(); // GitHub の時計は 10 分遅れ
    const reset = String((at - 600_000) / 1000 + 120);
    for (const [name, status, headers, text, waitMs] of [
      ["上限", 403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset, date }, "", 120_000],
      ["retry-after", 429, { "retry-after": "30" }, "", 30_000],
      ["時刻が無い", 403, {}, "You have exceeded a secondary rate limit", 60_000],
      ["長すぎる", 429, { "retry-after": "999999" }, "", 3_600_000],
      ["ただの権限不足", 403, { "x-ratelimit-remaining": "10" }, "Forbidden", 0],
    ] as const) {
      let now = at;
      let sent = 0;
      const f = (async () => (sent++ === 0 ? new Response(text, { status, headers }) : new Response("[]"))) as unknown as typeof fetch;
      const t = new GitHubTracker({ owner: "o", repo: "r", token: "t", fetch: f, now: () => now });
      await assert.rejects(t.listLabels(), new RegExp(String(status)), name);
      if (waitMs > 0) {
        now = at + waitMs - 1;
        await assert.rejects(t.listLabels(), /rate limit/, name);
        assert.equal(sent, 1, `${name}: 待つ間は送らない`);
        now = at + waitMs;
      }
      assert.deepEqual(await t.listLabels(), [], name);
    }
  });

  /** 1 つの応答だけを返す Tracker */
  const answering = (status: number, headers: Record<string, string> = {}, text = "") =>
    new GitHubTracker({ owner: "o", repo: "r", token: "t", fetch: (async () => new Response(text, { status, headers })) as unknown as typeof fetch });
  const failure = (p: Promise<unknown>) => p.then(() => assert.fail("失敗するはず"), (e: unknown) => e as Error);
  const denied = JSON.stringify({ message: "Resource not accessible by personal access token" });
  const operations = [
    ["ラベルを外す", (t: GitHubTracker) => t.setLabels("1", { remove: ["ai:ready"] })],
    ["ラベルを付ける", (t: GitHubTracker) => t.setLabels("1", { add: ["ai:running"] })],
    ["コメントする", (t: GitHubTracker) => t.addComment("1", "x")],
    ["一覧を読む", (t: GitHubTracker) => t.listLabels()],
  ] as const;

  it("rate limit ではない 403 は、権限の不足として区別できるエラーにする", async () => {
    for (const [name, run] of operations) {
      const e = await failure(run(answering(403, { "x-ratelimit-remaining": "10" }, denied)));
      assert.ok(e instanceof TrackerPermissionError, `${name}: ${e.constructor.name} ${e.message}`);
      assert.match(e.message, /403/, name);
    }
  });

  it("rate limit の 403 や 429、ほかの失敗は、権限の不足として扱わない", async () => {
    for (const [name, status, headers, text] of [
      ["上限に達した 403", 403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "9999999999" }, denied],
      ["retry-after のある 403", 403, { "retry-after": "30" }, ""],
      ["secondary rate limit の 403", 403, {}, "You have exceeded a secondary rate limit"],
      ["429", 429, {}, ""],
      ["401", 401, {}, "Bad credentials"],
      ["422", 422, {}, "Validation Failed"],
      ["500", 500, {}, ""],
      ["502", 502, {}, ""],
    ] as const) {
      for (const [op, run] of operations) {
        const t = answering(status, headers, text);
        const e = await failure(run(t));
        assert.ok(!(e instanceof TrackerPermissionError), `${name} / ${op}: ${e.message}`);
        // rate limit の後、要求を送らずに断るときも同じ
        assert.ok(!((await failure(run(t))) instanceof TrackerPermissionError), `${name} / ${op}（2 回目）`);
      }
    }
    const offline = new GitHubTracker({ owner: "o", repo: "r", token: "t", fetch: (async () => { throw new TypeError("fetch failed"); }) as typeof fetch });
    assert.ok(!((await failure(offline.setLabels("1", { add: ["x"] }))) instanceof TrackerPermissionError), "通信の失敗");
  });

  /**
   * PR 7 だけがある GitHub。PR の状態は、REST でも GraphQL でも読める。
   * read と mutate で、読み取りと Draft を外す要求への応答を差し替える。
   */
  const pullRequest = (
    pr: { draft?: boolean; state?: "OPEN" | "CLOSED" | "MERGED" } = {},
    over: { read?: () => Response; mutate?: () => Response } = {},
  ) => {
    const { draft = true, state = "OPEN" } = pr;
    const mutations: string[] = [];
    const f = (async (url: string, init: RequestInit) => {
      const { pathname } = new URL(url);
      const body = String(init.body ?? "");
      if (pathname === "/graphql" && /^\s*mutation/.test(JSON.parse(body).query)) {
        mutations.push(body);
        return over.mutate?.() ?? Response.json({ data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } } });
      }
      if (over.read) return over.read();
      if (pathname === "/graphql") {
        assert.ok(Object.values(JSON.parse(body).variables).includes(7), body);
        return Response.json({ data: { repository: { pullRequest: { id: "PR_node7", isDraft: draft, state, merged: state === "MERGED" } } } });
      }
      assert.deepEqual([init.method, pathname], ["GET", "/repos/o/r/pulls/7"]);
      return Response.json({ number: 7, node_id: "PR_node7", draft, state: state === "OPEN" ? "open" : "closed", merged: state === "MERGED" });
    }) as typeof fetch;
    return { tracker: new GitHubTracker({ owner: "o", repo: "r", token: "t", fetch: f }), mutations };
  };

  it("markReadyForReview は、開いている Draft の PR に markPullRequestReadyForReview を 1 回送る", async () => {
    const { tracker, mutations } = pullRequest();
    await tracker.markReadyForReview(7);
    assert.equal(mutations.length, 1);
    assert.match(mutations[0]!, /markPullRequestReadyForReview/);
    assert.match(mutations[0]!, /PR_node7/);
  });

  for (const [name, pr] of [
    ["Draft でない PR", { draft: false }],
    ["閉じた PR", { state: "CLOSED" }],
    ["マージ済みの PR", { state: "MERGED" }],
  ] as const) {
    it(`markReadyForReview は、${name}には変更の要求を送らず、エラーにもしない`, async () => {
      const { tracker, mutations } = pullRequest(pr);
      await tracker.markReadyForReview(7);
      assert.deepEqual(mutations, []);
    });
  }

  const graphqlError = (type: string | undefined, message: string) => () =>
    Response.json({ data: null, errors: [{ ...(type ? { type } : {}), message }] });

  it("markReadyForReview は、PR の状態を読めなければ失敗にし、変更の要求を送らない", async () => {
    for (const [name, read] of [
      ["500", () => new Response("", { status: 500 })],
      ["200 の errors", graphqlError(undefined, "Something went wrong")],
      ["形の違う応答", () => Response.json({ data: { repository: { pullRequest: null } } })],
    ] as const) {
      const { tracker, mutations } = pullRequest({}, { read });
      const e = await failure(tracker.markReadyForReview(7));
      assert.ok(!(e instanceof TrackerPermissionError), `${name}: ${e.message}`);
      assert.deepEqual(mutations, [], name);
    }
  });

  it("markReadyForReview は、200 で返る GraphQL の errors や一時的な失敗を、権限の不足ではない失敗にする", async () => {
    for (const [name, mutate] of [
      ["200 の errors", graphqlError(undefined, "Something went wrong")],
      ["200 の rate limit", graphqlError("RATE_LIMITED", "API rate limit exceeded")],
      ["502", () => new Response("", { status: 502 })],
      ["rate limit の 403", () => new Response("You have exceeded a secondary rate limit", { status: 403 })],
    ] as const) {
      const e = await failure(pullRequest({}, { mutate }).tracker.markReadyForReview(7));
      assert.ok(!(e instanceof TrackerPermissionError), `${name}: ${e.message}`);
      assert.ok(!(e instanceof TypeError), `${name}: ${e.message}`);
    }
  });

  it("markReadyForReview は、200 の FORBIDDEN や HTTP 403 を、権限の不足にする", async () => {
    const forbidden = graphqlError("FORBIDDEN", "Resource not accessible by personal access token");
    const http403 = () => new Response(denied, { status: 403, headers: { "x-ratelimit-remaining": "10" } });
    for (const [name, over] of [
      ["変更が FORBIDDEN", { mutate: forbidden }],
      ["変更が 403", { mutate: http403 }],
      ["読み取りが 403", { read: http403 }],
    ] as const) {
      const e = await failure(pullRequest({}, over).tracker.markReadyForReview(7));
      assert.ok(e instanceof TrackerPermissionError, `${name}: ${e.constructor.name} ${e.message}`);
    }
  });

  /** Link ヘッダー付きのページングを返す fetch */
  const paged = (pages: Record<string, { items: unknown[]; next?: string }>) => {
    const seen: string[] = [];
    const f = (async (url: string) => {
      seen.push(url);
      const p = pages[url];
      if (!p) return new Response("nf", { status: 404 });
      const headers: Record<string, string> = {};
      if (p.next) headers.link = `<${p.next}>; rel="next", <https://api.github.com/x?page=9>; rel="last"`;
      return new Response(JSON.stringify(p.items), { status: 200, headers });
    }) as typeof fetch;
    return { f, seen };
  };

  it("labeledAt は 100 件を超えるイベントでも最新の時刻を返す（K8）", async () => {
    const base = "https://api.github.com/repos/o/r/issues/1/events";
    const filler = (n: number) => Array.from({ length: n }, () => ({ event: "commented", created_at: "2026-12-26T10:30:00Z" }));
    const { f, seen } = paged({
      [`${base}?per_page=100`]: {
        items: [labeled("ai:ready", "2026-12-26T10:00:00Z"), ...filler(99)],
        next: `${base}?per_page=100&page=2`,
      },
      [`${base}?per_page=100&page=2`]: {
        items: [...filler(49), labeled("ai:ready", "2026-12-26T12:00:00Z")],
      },
    });
    const t = new GitHubTracker({ owner: "o", repo: "r", token: "t", fetch: f });
    assert.equal(await t.labeledAt("1", "ai:ready"), "2026-12-26T12:00:00.000Z");
    assert.equal(seen.length, 2);
  });

  it("listByLabel も全ページを取得する", async () => {
    const base = "https://api.github.com/repos/o/r/issues?labels=ai%3Aready&state=open&per_page=100&sort=created&direction=asc";
    const issue = (n: number) => ({ number: n, title: "", body: "", html_url: "", state: "open", labels: [] });
    const { f } = paged({
      [base]: { items: [issue(1)], next: `${base}&page=2` },
      [`${base}&page=2`]: { items: [issue(2)] },
    });
    const t = new GitHubTracker({ owner: "o", repo: "r", token: "t", fetch: f });
    assert.deepEqual((await t.listByLabel("ai:ready")).map((i) => i.number), [1, 2]);
  });

  it("別オリジンの next にはトークンを送らない", async () => {
    const base = "https://api.github.com/repos/o/r/issues/1/events?per_page=100";
    const { f, seen } = paged({ [base]: { items: [], next: "https://evil.example/steal" } });
    const t = new GitHubTracker({ owner: "o", repo: "r", token: "t", fetch: f });
    await assert.rejects(t.labeledAt("1", "ai:ready"), /想定外のページURL/);
    assert.deepEqual(seen, [base]);
  });

  it("nextLink は rel=next だけを拾う", () => {
    assert.equal(nextLink('<https://a/x?page=2>; rel="next", <https://a/x?page=5>; rel="last"'), "https://a/x?page=2");
    assert.equal(nextLink('<https://a/x?page=1>; rel="prev"'), null);
    assert.equal(nextLink(null), null);
  });
});
