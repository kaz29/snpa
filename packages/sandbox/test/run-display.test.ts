import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, it } from "node:test";
import { assertColor, blocks, COLOR_CODE, CONTROL, killAll, noPty, start, symbolOf } from "./follow-display.js";

const env: Record<string, string> = { CLAUDE_CODE_OAUTH_TOKEN: "dummy-token-for-test", GITHUB_TOKEN: "dummy-github-token-for-test" };
for (const who of ["AUTHOR", "COMMITTER"]) Object.assign(env, { [`GIT_${who}_NAME`]: "t", [`GIT_${who}_EMAIL`]: "t@t" });

/** リモート（bare）と指示書を用意して、snpa run --spec を実プロセスで実行する */
async function runSpec(opts: { tty?: boolean; env?: Record<string, string> } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "run-display-")));
  const [origin, repo, stacks] = [join(root, "origin.git"), join(root, "human"), join(root, "stacks")];
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env: { ...process.env, ...env }, stdio: "pipe" });
  git(root, "init", "-q", "--bare", "-b", "main", origin);
  git(root, "init", "-q", "-b", "main", repo);
  writeFileSync(join(repo, "README.md"), "x");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "init");
  git(repo, "remote", "add", "origin", origin);
  git(repo, "push", "-q", "origin", "main");
  writeFileSync(join(repo, "spec.md"), "# ページング\n");
  mkdirSync(join(stacks, "s"), { recursive: true });
  writeFileSync(join(stacks, "s/stack.yaml"), JSON.stringify({ image: "alpine:3.22", test: "true" }));
  const args = ["--import", import.meta.resolve("tsx"), resolve(import.meta.dirname, "run-display-cli.ts"),
    "run", "--spec", join(repo, "spec.md"), "--stack", "s", "--stacks-dir", stacks, "--runs-root", join(root, "runs"), "--github", "o/r"];
  const p = start(args, { tty: opts.tty, env: { ...env, ...opts.env } });
  const { code } = await p.exited;
  assert.equal(code, 40, p.out());
  const all = blocks(p.out());
  const find = (re: RegExp) => {
    const found = all.find((b) => re.test(b.text));
    assert.ok(found, `${re} がありません:\n${p.out()}`);
    return found;
  };
  const tests = all.filter((b) => /テスト: (成功|失敗)/.test(b.text));
  assert.equal(tests.length, 3, p.out());
  const [expected, failure, success] = tests;
  return {
    out: p.out(),
    start: find(/テストの実装/),
    expected: expected!, failure: failure!, success: success!,
    warning: find(/気になる点/),
    plain: find(/通常の記録/),
    // 質問で停止した出来事は、最後の 1 件
    question: all.at(-1)!,
    count: all.length,
  };
}

afterEach(killAll);

describe("run --spec の実行中の表示", () => {
  it("--follow と同じ記号にする。端末でなければ制御文字を出さない", async () => {
    const r = await runSpec();
    const symbols = [r.start, r.expected, r.failure, r.success, r.warning, r.question].map(symbolOf);
    assert.ok(symbols.every(Boolean), r.out);
    assert.equal(new Set(symbols).size, symbols.length, r.out);
    assert.equal(symbolOf(r.plain), null);
    // spec_commit、フェーズの開始と終了（2 つ）、テスト 3 件、ログ 2 件、質問で停止
    assert.equal(r.count, 11, r.out);
    assert.match(r.failure.text, /cli\.log/);
    assert.doesNotMatch(r.expected.text, /cli\.log/);
    assert.doesNotMatch(r.out, CONTROL);
  });

  it("端末では同じ色を付け、スピナーの行は出さない", { skip: noPty }, async () => {
    const r = await runSpec({ tty: true });
    assertColor(r.start, "blue");
    assertColor(r.expected, "gray");
    assertColor(r.failure, "red");
    assertColor(r.success, "green");
    assertColor(r.warning, "yellow");
    assertColor(r.question, "yellow");
    assertColor(r.plain, "gray");
    assert.doesNotMatch(r.out, /経過|\x1b\[\?25l/);
  });

  it("端末でも NO_COLOR があれば色を付けない", { skip: noPty }, async () => {
    const r = await runSpec({ tty: true, env: { NO_COLOR: "1" } });
    assert.doesNotMatch(r.out, COLOR_CODE);
  });
});
