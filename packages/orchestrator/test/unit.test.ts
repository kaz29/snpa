import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { GitHubTracker, nextLink } from "../src/adapters/github.js";
import { Config } from "../src/orchestrator/config.js";
import { isSafeSpecPath, parseDependencies, parseSpecPath, resolveSpecFile } from "../src/orchestrator/orchestrator.js";
import { renderSpecAddendum } from "../src/orchestrator/proposal.js";
import { LegacyStateError, assertNoLegacyStates } from "../src/orchestrator/state.js";
import type { Blocker } from "@agent-sandbox/common";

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
});

describe("issue本文の解釈", () => {
  it("spec / 依存", () => {
    assert.equal(parseSpecPath("説明\nspec: docs/a.md\n"), "docs/a.md");
    assert.equal(parseSpecPath("なし"), null);
    assert.deepEqual(parseDependencies("Blocked by #3\nblocked by #12"), [3, 12]);
  });
});

describe("設定: repo.baseBranch（K1）", () => {
  const parse = (repo: Record<string, unknown>) =>
    Config.safeParse({ repo: { owner: "o", name: "r", cloneUrl: "/r.git", ...repo }, runsRoot: "runs", sandbox: { command: ["x"] } });

  it("省略時は main、空文字は拒否する", () => {
    assert.equal(parse({}).data?.repo.baseBranch, "main");
    assert.equal(parse({ baseBranch: "develop" }).data?.repo.baseBranch, "develop");
    assert.equal(parse({ baseBranch: "" }).success, false);
  });
});

describe("設定: approvers の廃止", () => {
  const base = { repo: { owner: "o", name: "r", cloneUrl: "/r.git" }, runsRoot: "runs", sandbox: { command: ["x"] } };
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

  it("listByLabel はPRを除外し、ラベルをエンコードする", async () => {
    const t = mk({
      "GET /repos/o/r/issues": [
        { number: 1, title: "a", body: null, html_url: "u1", state: "open", labels: [{ name: "ai:ready" }] },
        { number: 2, title: "pr", body: "", html_url: "u2", state: "open", labels: [], pull_request: {} },
      ],
    });
    const items = await t.listByLabel("ai:ready");
    assert.deepEqual(items.map((i) => i.number), [1]);
    assert.equal(items[0]!.body, "");
    assert.match(calls.at(-1)!.url, /labels=ai%3Aready/);
  });

  it("setLabels は無いラベルの404を無視して追加する", async () => {
    const t = mk({ "DELETE /repos/o/r/issues/1/labels/ai%3Aready": 404 });
    await t.setLabels("1", { remove: ["ai:ready"], add: ["ai:running"] });
    const last = calls.at(-1)!;
    assert.equal(last.method, "POST");
    assert.equal(last.body, JSON.stringify({ labels: ["ai:running"] }));
  });

  it("getLabelActor は最後に付けた人を返す", async () => {
    const t = mk({
      "GET /repos/o/r/issues/1/events": [
        { event: "labeled", label: { name: "ai:approved" }, actor: { login: "alice" } },
        { event: "unlabeled", label: { name: "ai:approved" }, actor: { login: "alice" } },
        { event: "labeled", label: { name: "ai:approved" }, actor: { login: "kaz29" } },
      ],
    });
    assert.equal(await t.getLabelActor("1", "ai:approved"), "kaz29");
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

  it("getLabelActor は 100 件を超えるイベントでも最新の付与者を返す（K8）", async () => {
    const base = "https://api.github.com/repos/o/r/issues/1/events";
    const filler = (n: number) => Array.from({ length: n }, () => ({ event: "commented", actor: { login: "x" } }));
    const { f, seen } = paged({
      [`${base}?per_page=100`]: {
        items: [{ event: "labeled", label: { name: "ai:approved" }, actor: { login: "kaz29" } }, ...filler(99)],
        next: `${base}?per_page=100&page=2`,
      },
      [`${base}?per_page=100&page=2`]: {
        items: [...filler(49), { event: "labeled", label: { name: "ai:approved" }, actor: { login: "mallory" } }],
      },
    });
    const t = new GitHubTracker({ owner: "o", repo: "r", token: "t", fetch: f });
    assert.equal(await t.getLabelActor("1", "ai:approved"), "mallory");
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
    await assert.rejects(t.getLabelActor("1", "ai:approved"), /想定外のページURL/);
    assert.deepEqual(seen, [base]);
  });

  it("nextLink は rel=next だけを拾う", () => {
    assert.equal(nextLink('<https://a/x?page=2>; rel="next", <https://a/x?page=5>; rel="last"'), "https://a/x?page=2");
    assert.equal(nextLink('<https://a/x?page=1>; rel="prev"'), null);
    assert.equal(nextLink(null), null);
  });
});
