import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { z } from "zod";
import { Config } from "../src/orchestrator/config.js";

/* 設定の auth の検証（docs/specs/issue-226.md） */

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
