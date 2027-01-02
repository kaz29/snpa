import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { expectEnglish, node, TSX } from "../../common/test/english-check.js";
import { startFakeGitHub, type FakeGitHub } from "./fake-github.js";

/* SNPA_LANG=en の run の経過と結果、始める前の失敗（docker は使わない） */

const SECRET = "dummy-secret-value-0123456789";
const AUTH = { CLAUDE_CODE_OAUTH_TOKEN: "dummy-claude-token", GITHUB_TOKEN: SECRET };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, LC_ALL: "C", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).trim();

let github: FakeGitHub;
before(async () => { github = await startFakeGitHub(); });
after(() => github.close());

function setup({ origin = true } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "snpa-en-run-")));
  const bare = join(root, "origin.git");
  const repo = join(root, "human");
  git(root, "init", "-q", "--bare", "-b", "main", bare);
  git(root, "init", "-q", "-b", "main", repo);
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  };
  put("README.md", "x");
  put(".gitignore", "ignored.md\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "init");
  if (origin) {
    git(repo, "remote", "add", "origin", bare);
    git(repo, "push", "-q", "origin", "main");
  }
  put("spec.md", "# paging\nlimit?\n");
  const stacksDir = join(root, "stacks");
  mkdirSync(join(stacksDir, "s"), { recursive: true });
  writeFileSync(join(stacksDir, "s/stack.yaml"), "image: x\ntest: x\n");
  const runsRoot = join(root, "runs");
  const out = join(runsRoot, "o/r", "spec-9b5bf6", "out");
  const snpa = (args: string[], env: Record<string, string> = {}, cwd = repo) =>
    node(["--import", TSX, join(import.meta.dirname, "english-run-cli.ts"), "run", ...args, "--stack", "s", "--stacks-dir", stacksDir, "--runs-root", runsRoot, "--github", "o/r", "--github-api", github.apiBase], { cwd, env: { ...AUTH, ...env } });
  return { root, repo, put, runsRoot, stacksDir, out, snpa };
}

describe("英語の表示: run の経過と結果", () => {
  for (const [end, code, part] of [
    ["succeeded", 0, "snpa clean --output-dir"],
    ["blocked", 40, "q1"],
    ["loop_exceeded", 20, "spec.md"],
    ["failed", 10, "X_FAILED"],
    ["fatal", 30, "X_FATAL"],
    ["crash", 10, "crash"],
    ["cancelled", 130, /interrupt|cancel|abort/i],
  ] as const) {
    it(`${end} で終わる run。続けて実行したときも`, async () => {
      const s = setup();
      const env = { FAKE_RUN: end };
      const first = await s.snpa(["--spec", "spec.md", "--name", "en"], env);
      expectEnglish(first, code, "pnpm test", "careful", part);
      assert.ok(!(first.out + first.err).includes(SECRET), "秘密情報は伏せる");
      assert.ok(!(first.out + first.err).includes("\x1b[2J"), "端末の制御文字は取り除く");
      expectEnglish(await s.snpa(["--spec", "spec.md", "--name", "en"], env), code, "en");
    });
  }
});

describe("英語の表示: run を始める前の失敗", () => {
  it("指示書を使えない", async () => {
    const s = setup();
    s.put("empty.md", "");
    s.put("ignored.md", "x");
    mkdirSync(join(s.repo, "dir.md"));
    symlinkSync("spec.md", join(s.repo, "link.md"));
    writeFileSync(join(s.root, "outside.md"), "x");
    for (const spec of ["none.md", "empty.md", "ignored.md", "dir.md", "link.md", join(s.root, "outside.md")]) {
      expectEnglish(await s.snpa(["--spec", spec]), 30, spec);
    }
  });

  it("認証情報、--name、スタックが足りないか不正", async () => {
    const s = setup();
    expectEnglish(await s.snpa(["--spec", "spec.md"], { CLAUDE_CODE_OAUTH_TOKEN: "" }), 30, "CLAUDE_CODE_OAUTH_TOKEN");
    expectEnglish(await s.snpa(["--spec", "spec.md"], { GITHUB_TOKEN: "" }), 30, "GITHUB_TOKEN");
    for (const name of ["a b", "issue-1", "a..b"]) expectEnglish(await s.snpa(["--spec", "spec.md", "--name", name]), 30, "--name");
    writeFileSync(join(s.stacksDir, "s/stack.yaml"), "image: x\n");
    expectEnglish(await s.snpa(["--spec", "spec.md"]), 30, "STACK_INVALID");
    writeFileSync(join(s.stacksDir, "s/stack.yaml"), `image: x\ntest: x\nenv: { A: ${SECRET} }\n`);
    expectEnglish(await s.snpa(["--spec", "spec.md"]), 30, "env.A", "GITHUB_TOKEN");
    writeFileSync(join(s.stacksDir, "s/stack.yaml"), "image: x\ntest: x\nregistries: [{ scope: '@a', host: a.example.com, tokenEnv: REG }]\n");
    expectEnglish(await s.snpa(["--spec", "spec.md"]), 30, "REG");
    writeFileSync(join(s.stacksDir, "s/stack.yaml"), "image: x\ntest: x\ncomposerAuth: [{ type: github, tokenEnv: COMP }]\n");
    expectEnglish(await s.snpa(["--spec", "spec.md"]), 30, "COMP");
    expectEnglish(await s.snpa(["--spec", "spec.md"], { COMP: "abc" }), 30, "COMP");
  });

  it("リポジトリの状態が使えない", async () => {
    const none = setup({ origin: false });
    expectEnglish(await none.snpa(["--spec", "spec.md"]), 30, "origin");
    const outside = mkdtempSync(join(tmpdir(), "snpa-en-outside-"));
    expectEnglish(await none.snpa(["--issue", "1"], {}, outside), 30, "--issue");
    const s = setup();
    expectEnglish(await s.snpa(["--spec", "spec.md", "--base", "nope"]), 30, "nope");
  });

  it("issue を指示書にできない", async () => {
    const s = setup();
    const html = (text: string) => `<p dir="auto">${text}</p>`;
    const cases: [number, object][] = [
      [1, { state: "closed" }],
      [2, { pull_request: {} }],
      [3, { body: "" }],
      [4, { body: "text <b>x</b>" }], // 表示結果が無い
      [5, { body: "text <!-- hidden -->", body_html: html("text ") }],
      [6, { body: "spec: a.md", body_html: html("spec: a.md") }],
      [7, { body: "spec: a b c", body_html: html("spec: a b c") }],
    ];
    for (const [number, issue] of cases) github.putIssue("r", { number, title: "paging", ...issue });
    for (const number of [...cases.map(([n]) => n), 99]) {
      const r = await s.snpa(["--issue", String(number)]);
      assert.notEqual(r.code, 0, r.out);
      expectEnglish(r, r.code!, `#${number}`);
    }
  });

  it("書きかけの記録が読めないか、指示書が違う", async () => {
    const s = setup();
    assert.equal((await s.snpa(["--spec", "spec.md", "--name", "en"])).code, 0);
    s.put("other.md", "# other\n");
    expectEnglish(await s.snpa(["--spec", "other.md", "--name", "en"]), 30, "--name");
    const request = join(s.runsRoot, "o/r/en/out/request.json");
    const saved = readFileSync(request, "utf8");
    writeFileSync(request, "{");
    const broken = await s.snpa(["--spec", "spec.md", "--name", "en"]);
    expectEnglish(broken, 30, "request.json");
    writeFileSync(request, saved);
    writeFileSync(join(s.runsRoot, "o/r/en/out/status.json"), "{");
    const unreadable = await s.snpa(["--spec", "spec.md", "--name", "en"]);
    assert.notEqual(unreadable.code, 0, unreadable.out);
    expectEnglish(unreadable, unreadable.code!, "status.json");
  });
});
