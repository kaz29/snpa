import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { sh } from "./container-helpers.js";

export const HOST = "npm.pkg.github.com";
/** 名前からは秘密情報と分からない環境変数と値。スタックの registries を見て伏せることを確かめる */
export const TOKEN_ENV = "MY_NPM_PAT";
export const TOKEN = "regvalue0123456789abcdefXYZ";
export const registry = (over: Record<string, unknown> = {}) => ({ scope: "@my-org", host: HOST, tokenEnv: TOKEN_ENV, ...over });

/** 書きかけが stash にも、どのコミットオブジェクト（参照の無いものを含む）にも残っていないことを確かめる */
export function assertNoTokenCommit(dir: string, token = TOKEN) {
  const objects = sh("git", ["cat-file", "--batch-all-objects", "--batch-check=%(objecttype) %(objectname)"], dir).split("\n");
  for (const sha of objects.filter((o) => o.startsWith("commit ")).map((o) => o.slice(7))) {
    assert.ok(!sh("git", ["cat-file", "commit", sha], dir).includes(token), `コミットメッセージにトークンがあります: ${sha}`);
    assert.ok(!sh("git", ["ls-tree", "-r", "-t", "--name-only", sha], dir).includes(token), `ファイル名にトークンがあります: ${sha}`);
    assert.equal(spawnSync("git", ["grep", "-q", "-a", "-F", token, sha], { cwd: dir }).status, 1, `ファイルの中身にトークンがあります: ${sha}`);
  }
}
