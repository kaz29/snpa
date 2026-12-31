import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { sh } from "./container-helpers.js";

export const HOST = "npm.pkg.github.com";
/** 名前からは秘密情報と分からない環境変数と値。スタックの registries を見て伏せることを確かめる */
export const TOKEN_ENV = "MY_NPM_PAT";
export const TOKEN = "regvalue0123456789abcdefXYZ";
export const registry = (over: Record<string, unknown> = {}) => ({ scope: "@my-org", host: HOST, tokenEnv: TOKEN_ENV, ...over });

/** 書きかけが stash にも、どのオブジェクト（参照の無い blob を含む）にも残っていないことを確かめる */
export function assertNoTokenCommit(dir: string, token = TOKEN) {
  const objects = sh("git", ["cat-file", "--batch-all-objects", "--batch-check=%(objecttype) %(objectname)"], dir).split("\n");
  // すべての中身を 1 度に読む。tree にはファイル名が入る
  const all = spawnSync("git", ["cat-file", "--batch-all-objects", "--batch"], { cwd: dir, maxBuffer: 1024 * 1024 * 1024 });
  assert.equal(all.status, 0, String(all.stderr));
  assert.ok(!all.stdout.includes(token), "参照の無いオブジェクトにトークンがあります");
  for (const sha of objects.filter((o) => o.startsWith("commit ")).map((o) => o.slice(7))) {
    assert.ok(!sh("git", ["cat-file", "commit", sha], dir).includes(token), `コミットメッセージにトークンがあります: ${sha}`);
    assert.ok(!sh("git", ["ls-tree", "-r", "-t", "--name-only", sha], dir).includes(token), `ファイル名にトークンがあります: ${sha}`);
    // git grep は、長い値を渡すと失敗する
    const blobs = sh("git", ["ls-tree", "-r", "--format=%(objecttype) %(objectname)", sha], dir).split("\n").filter((o) => o.startsWith("blob "));
    for (const blob of blobs) {
      const content = spawnSync("git", ["cat-file", "blob", blob.slice(5)], { cwd: dir, maxBuffer: 1024 * 1024 * 1024 });
      assert.equal(content.status, 0, String(content.stderr));
      assert.ok(!content.stdout.includes(token), `ファイルの中身にトークンがあります: ${sha}`);
    }
  }
}
