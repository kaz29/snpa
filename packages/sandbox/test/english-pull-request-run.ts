/** テスト用: 承認の前の PR を開き、承認されたことにして本文を書き換え、本文と失敗の文を JSON で出す */
import { earlyPullRequestText, ensurePullRequest, PENDING_LINES, pullRequestText, selectGitHub } from "../src/pull-request.js";
import { startFakeGitHub } from "./fake-github.js";

const github = await startFakeGitHub();
const { signal } = new AbortController();
const issue = { id: "1", title: "title" };
const finding = { severity: "should" as const, file: "a.ts", line: 1, problem: "problem", suggestion: "suggestion" };
const bodies: Record<string, string> = {};
const errors: Record<string, string> = {};
const warnings: string[] = [];
const ensure = (repo: string, input: object) =>
  ensurePullRequest({ owner: "o", repo, apiBase: github.apiBase, token: "tok" }, { title: "t", body: "b", branch: "ai/x", baseBranch: "main", draft: true, ...input }, signal, (m) => warnings.push(m));
const failing = async (name: string, f: () => unknown) => {
  try {
    await f();
  } catch (e) {
    errors[name] = (e as Error).message;
  }
};

const cases = {
  findings: { loop: 1, summary: "good", findings: [finding, { ...finding, suggestion: "- a list" }] },
  empty: { loop: 1, summary: "", findings: [] },
  long: { loop: 1, summary: "a".repeat(40_000), findings: Array.from({ length: 40 }, () => ({ ...finding, problem: "p".repeat(2_000) })) },
};
for (const [name, review] of Object.entries(cases)) {
  await ensure(name, earlyPullRequestText(issue));
  bodies[`${name}:early`] = github.pulls(name)[0]!.body;
  await ensure(name, pullRequestText(issue, review));
  bodies[name] = github.pulls(name)[0]!.body;
}

github.fail("POST", "draft", { status: 422, message: "Draft pull requests are not supported in this repository." });
await ensure("draft", {});
for (const [name, status, message] of [["forbidden", 403, "no"], ["refs", 422, "not all refs are readable"], ["nothing", 422, "No commits between main and ai/x"]] as const) {
  github.fail("POST", name, { status, message });
  await failing(name, () => ensure(name, {}));
}
await ensure("patch", earlyPullRequestText(issue));
github.fail("PATCH", "patch", { status: 422, message: "too long" });
await ensure("patch", pullRequestText(issue, cases.empty));
await failing("unreachable", () => ensurePullRequest({ owner: "o", repo: "r", apiBase: "http://127.0.0.1:1", token: "tok" }, { title: "t", body: "b", branch: "x", baseBranch: "main", draft: true }, signal, () => {}));
await failing("notConfigured", () => selectGitHub({} as never, {}));
await github.close();
console.log(JSON.stringify({ pending: PENDING_LINES, bodies, errors, warnings }));
