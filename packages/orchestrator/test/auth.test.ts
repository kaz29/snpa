import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { z } from "zod";
import { droppedAliasMessage, droppedAliases, hookEnv, projectEnv } from "../src/orchestrator/auth.js";
import { Config } from "../src/orchestrator/config.js";

/* 設定の auth の検証と、子プロセスに渡す環境変数（docs/specs/issue-226.md） */

const parse = (auth: unknown) =>
  Config.safeParse({ repo: { owner: "o", name: "r", cloneUrl: "/r.git" }, runsRoot: "/runs", sandbox: { cli: ["snpa"] }, auth });
const KEYS = ["githubTokenEnv", "claudeOauthTokenEnv", "anthropicApiKeyEnv"] as const;

describe("設定の auth", () => {
  it("環境変数の名前（大文字、数字、_。先頭は数字以外）を受け付ける", () => {
    for (const key of KEYS) {
      for (const name of ["A", "_X", "GITHUB_TOKEN_2"]) {
        const r = parse({ [key]: name });
        assert.ok(r.success, `${key}: ${name}`);
        assert.deepEqual((r.data as { auth?: unknown }).auth, { [key]: name });
      }
    }
  });

  it("名前の形の誤りは項目を示して断り、書かれた文字列を出さない", () => {
    for (const key of KEYS) {
      for (const value of ["ghp_Zz9writtenByMistake", "sk-ant-ZZ9", "9ZZ_TOKEN", "ZZ9-TOKEN", "ZZ9 TOKEN", " ZZ9", "ZZ9\n", "トークン", "", 987654321, ["ZZ9"]]) {
        const r = parse({ [key]: value });
        assert.ok(!r.success, `${key}: ${JSON.stringify(value)}`);
        const message = z.prettifyError(r.error);
        assert.match(message, new RegExp(key));
        assert.doesNotMatch(message, /writtenByMistake|ZZ9|9ZZ|トークン$|987654321/);
      }
    }
  });

  it("知らない項目と、項目の並びでない auth は断り、書かれた値を出さない", () => {
    for (const auth of [{ githubToken: "ghp_writtenByMistake" }, { githubTokenEnv: "A", extra: "ghp_writtenByMistake" }, "ghp_writtenByMistake", ["ghp_writtenByMistake"]]) {
      const r = parse(auth);
      assert.ok(!r.success, JSON.stringify(auth));
      const message = z.prettifyError(r.error);
      assert.match(message, /auth/);
      assert.doesNotMatch(message, /writtenByMistake/);
    }
  });

  it("Claude の 2 つを両方書くと、両方の項目を示して断る", () => {
    const r = parse({ claudeOauthTokenEnv: "A", anthropicApiKeyEnv: "B" });
    assert.ok(!r.success);
    const message = z.prettifyError(r.error);
    assert.match(message, /claudeOauthTokenEnv/);
    assert.match(message, /anthropicApiKeyEnv/);
  });
});

describe("子プロセスに渡す環境変数", () => {
  /** claude が、指定した認証情報より優先するもの */
  const OVERRIDES = {
    ANTHROPIC_AUTH_TOKEN: "common",
    CLAUDE_CODE_USE_BEDROCK: "1",
    CLAUDE_CODE_USE_VERTEX: "1",
    CLAUDE_CODE_USE_FOUNDRY: "1",
    CLAUDE_CODE_USE_ANTHROPIC_AWS: "1",
    CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD: "1",
    CLAUDE_CODE_USE_MANTLE: "1",
  };

  for (const [field, target] of [["claudeOauthTokenEnv", "CLAUDE_CODE_OAUTH_TOKEN"], ["anthropicApiKeyEnv", "ANTHROPIC_API_KEY"]] as const) {
    it(`${field} を指定したら、claude がそれより優先する変数は渡さない`, () => {
      assert.deepEqual(projectEnv({ [field]: "MINE" }, ["MINE"], { ...OVERRIDES, MINE: "own", PATH: "/bin" }), { [target]: "own", PATH: "/bin" });
    });
  }

  it("Claude の指定が無ければ、claude の認証の変数はそのまま渡す", () => {
    assert.deepEqual(projectEnv(undefined, [], OVERRIDES), OVERRIDES);
    assert.deepEqual(projectEnv({ githubTokenEnv: "MINE" }, ["MINE"], { ...OVERRIDES, MINE: "own" }), { ...OVERRIDES, GITHUB_TOKEN: "own" });
  });

  it("ほかのプロジェクトの auth に GH_TOKEN などが書かれていたら、auth の無いプロジェクトには渡さない", () => {
    for (const name of ["GH_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"]) {
      assert.deepEqual(projectEnv(undefined, [name], { GITHUB_TOKEN: "common", [name]: "other" }), { GITHUB_TOKEN: "common" });
    }
  });
  it("取り除いた認証情報と同じ値の、別の名前の変数も渡さない", () => {
    const base = { GITHUB_TOKEN: "common-token", GH_TOKEN: "common-gh-token", MINE: "own-token", OTHER: "other-token", PATH: "/bin" };
    const aliases = { A: "common-token", B: "common-gh-token\n", C: "other-token" };
    assert.deepEqual(projectEnv({ githubTokenEnv: "MINE" }, ["MINE", "OTHER"], { ...base, ...aliases }), { GITHUB_TOKEN: "own-token", PATH: "/bin" });
    // 共通の値は使うので、その別名は残る。sandbox が、GITHUB_TOKEN と同じだと示して止める
    assert.deepEqual(projectEnv(undefined, ["MINE", "OTHER"], { ...base, ...aliases }), { GITHUB_TOKEN: "common-token", GH_TOKEN: "common-gh-token", A: "common-token", B: "common-gh-token\n", PATH: "/bin" });
  });

  it("取り除いたトークンが COPILOT_GITHUB_TOKEN と同じ値でも、別名は渡さない。COPILOT_GITHUB_TOKEN 自体は残す", () => {
    const base = { GITHUB_TOKEN: "common-token", COPILOT_GITHUB_TOKEN: "common-token", ALIAS: "common-token", MINE: "own-token" };
    assert.deepEqual(projectEnv({ githubTokenEnv: "MINE" }, ["MINE"], base), { GITHUB_TOKEN: "own-token", COPILOT_GITHUB_TOKEN: "common-token" });
    assert.deepEqual(droppedAliases({ githubTokenEnv: "MINE" }, ["MINE"], base), ["ALIAS"]);
  });

  it("渡さない別名の注意に、hook には渡るものだけを、hook があるときだけ書く", () => {
    const base = { GITHUB_TOKEN: "common-token", ALIAS: "common-token", MINE: "own-token" };
    const dropped = droppedAliases({ githubTokenEnv: "MINE" }, ["MINE"], base);
    assert.deepEqual(dropped, ["ALIAS"]);
    const env = hookEnv(["MINE"], base);
    const message = droppedAliasMessage([...dropped, "MINE"], env);
    assert.match(message, /hooks\.review のコマンドには、ALIAS を渡します/);
    assert.doesNotMatch(droppedAliasMessage(dropped), /hooks\.review/);
    assert.doesNotMatch(droppedAliasMessage(["MINE"], env), /hooks\.review/);
  });

  it("自分の認証情報と同じ値の変数と、短い値の変数は残す", () => {
    const env = projectEnv({ githubTokenEnv: "MINE" }, ["MINE"], { GITHUB_TOKEN: "own-token", MINE: "own-token", GH_TOKEN: "1", ALIAS: "own-token", SHLVL: "1" });
    assert.deepEqual(env, { GITHUB_TOKEN: "own-token", ALIAS: "own-token", SHLVL: "1" });
  });
});
