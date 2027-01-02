import assert from "node:assert/strict";
import { basename, dirname } from "node:path";
import { describe, it } from "node:test";
import { HOOK_OUTPUT, addIssue, alive, completed, fakeHook, waitFor } from "./hook-helpers.js";
import { T, sleep } from "./helpers.js";
import { fakeGitHub, project, projectsRoot, snpaStart, writeConfig } from "./projects-helpers.js";

/* 完了の hook: 本物の `snpa start` を別プロセスで動かす（docs/specs/issue-193.md） */

/** hook に渡してはいけない、決まった名前の認証情報 */
const CREDENTIALS = {
  GITHUB_TOKEN: "secret-common-github",
  GH_TOKEN: "secret-common-gh",
  GITHUB_ENTERPRISE_TOKEN: "secret-common-github-enterprise",
  GH_ENTERPRISE_TOKEN: "secret-common-gh-enterprise",
  CLAUDE_CODE_OAUTH_TOKEN: "secret-common-oauth",
  ANTHROPIC_API_KEY: "secret-common-apikey",
  ANTHROPIC_AUTH_TOKEN: "secret-common-auth-token",
};
/** 渡す変数。値が認証情報と同じでも、名前が当たらなければ渡す */
const PASSED = {
  HOOK_TOKEN: "hook-own-token",
  SAME_AS_GITHUB: CREDENTIALS.GITHUB_TOKEN,
  COPILOT_GITHUB_TOKEN: "copilot-token",
};

describe("完了の hook: snpa start", { concurrency: 2 }, () => {
  it("相対パスは起動した場所から見て、認証情報を除いた環境変数を渡し、コマンドの出力はログに載せない", T, async () => {
    const gh = await fakeGitHub();
    const dir = projectsRoot();
    const hook = fakeHook();
    hook.mode("fail");
    const { s, yaml } = project(dir, gh, "alpha", { config: { hooks: hook.hooks(), maxRetries: 0 } });
    writeConfig(dir, "alpha", { ...yaml, runsRoot: s.config.runsRoot, hooks: { review: { command: [`./${basename(hook.path)}`] } } });
    addIssue(s, 1);
    const p = snpaStart([`${dir}/alpha/config.yaml`], { cwd: dirname(hook.path), env: { ...CREDENTIALS, ...PASSED } });
    await p.wait(() => hook.calls().length === 1, "hook の呼び出し");
    const [call] = hook.calls();
    assert.ok(completed(s, 1));
    for (const name of Object.keys(CREDENTIALS)) assert.equal(call!.env[name], undefined, name);
    for (const [name, value] of Object.entries(PASSED)) assert.equal(call!.env[name], value, name);
    assert.equal(call!.env.PATH, process.env.PATH);
    assert.equal(call!.input.repo.apiBase, gh.apiBase);

    const id = call!.input.deliveryId as string;
    await p.wait(() => p.logs().some((l) => l.level === "error" && l.deliveryId === id), "エラーのログ");
    const error = p.logs().find((l) => l.level === "error" && l.deliveryId === id)!;
    assert.equal(error.runId, "issue-1");
    await p.stop();
    assert.ok(!p.output().includes(HOOK_OUTPUT), p.output());
  });

  it("--all では、どのプロジェクトの auth に指定した変数も、hook に渡さない", T, async () => {
    const gh = await fakeGitHub();
    const dir = projectsRoot();
    const hook = fakeHook();
    const auth = { githubTokenEnv: "ALPHA_GITHUB", anthropicApiKeyEnv: "ALPHA_CLAUDE" };
    const { s } = project(dir, gh, "alpha", { file: { auth, hooks: hook.hooks() } });
    project(dir, gh, "beta", { file: { auth: { claudeOauthTokenEnv: "BETA_CLAUDE" } } });
    const dedicated = { ALPHA_GITHUB: "secret-alpha-github", ALPHA_CLAUDE: "secret-alpha-claude", BETA_CLAUDE: "secret-beta-claude" };
    addIssue(s, 1);
    const p = snpaStart(["--all", "--projects-dir", dir], { env: { ...CREDENTIALS, ...PASSED, ...dedicated } });
    await p.wait(() => hook.calls().length === 1, "hook の呼び出し");
    const { env } = hook.calls()[0]!;
    for (const name of [...Object.keys(CREDENTIALS), ...Object.keys(dedicated)]) assert.equal(env[name], undefined, name);
    for (const [name, value] of Object.entries(PASSED)) assert.equal(env[name], value, name);
    await p.stop();
  });

  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    it(`${signal} で終了すると子プロセスも残さず、次の起動で同じ deliveryId でやり直す`, T, async (t) => {
      const gh = await fakeGitHub();
      const dir = projectsRoot();
      const hook = fakeHook();
      t.after(() => hook.cleanup());
      hook.mode("hang");
      const { s } = project(dir, gh, "alpha", { file: { hooks: hook.hooks({ timeoutMs: 600_000 }), maxRetries: 0 } });
      addIssue(s, 1);
      const args = ["--all", "--projects-dir", dir];
      const first = snpaStart(args);
      await first.wait(() => hook.calls().length === 1, "hook の呼び出し");
      await first.stop(signal);
      const [call] = hook.calls();
      await waitFor(() => !alive(call!.pid) && !alive(call!.childPid!), "子プロセスの終了", 5_000);

      hook.mode("ok");
      const second = snpaStart(args);
      await second.wait(() => hook.calls().length === 2, "やり直し");
      assert.equal(hook.ids()[1], hook.ids()[0]);
      await sleep(500);
      await second.stop();
    });
  }

  it("hooks の知らない名前は、起動時にエラーになる", T, async () => {
    const gh = await fakeGitHub();
    const dir = projectsRoot();
    project(dir, gh, "alpha", { file: { hooks: { reveiw: { command: ["true"] } } } });
    const p = snpaStart([`${dir}/alpha/config.yaml`]);
    assert.equal(await p.exitCode(), 2, p.output());
    assert.match(p.output(), /hooks\.reveiw/);
  });
});
