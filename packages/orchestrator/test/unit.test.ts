import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { GitHubTracker } from "../src/adapters/github.js";
import { parseDependencies, parseSpecPath } from "../src/orchestrator/orchestrator.js";
import { parseAnswers, renderProposal, renderSpecAddendum } from "../src/orchestrator/proposal.js";
import type { Blocker } from "@agent-sandbox/common";

const blockers: Blocker[] = [
  { id: "b1", kind: "spec_ambiguity", question: "上限は？", evidence: "節3", impact: "境界値", options: [{ label: "100", description: "既存と同じ" }] },
  { id: "b2", kind: "missing_info", question: "認証方式は？", evidence: "", impact: "", options: [] },
];

describe("proposal", () => {
  const body = renderProposal({
    runId: "issue-1",
    round: 1,
    maxRounds: 3,
    approvedLabel: "ai:approved",
    blockers,
    proposals: [
      { blockerId: "b1", answer: "最大100", rationale: "既存に合わせる" },
      { blockerId: "b2", answer: "", rationale: "" },
    ],
  });

  it("回答案を読み戻せる（空の回答は除外）", () => {
    const a = parseAnswers(body);
    assert.equal(a.get("b1"), "最大100");
    assert.equal(a.has("b2"), false);
  });

  it("人の編集（回答の追記）が反映される", () => {
    const edited = body.replace("~~~answer\n\n~~~", "~~~answer\nJWT\n~~~");
    assert.equal(parseAnswers(edited).get("b2"), "JWT");
  });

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
});
