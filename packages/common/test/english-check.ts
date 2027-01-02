/** テスト用: 英語のときの出力に日本語が無いことを確かめる。言語はプロセスごとに決まるので、別のプロセスで動かす */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** findUntranslated と同じく、ひらがな、カタカナ、漢字、全角の記号と英数字 */
export const JAPANESE = /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}\u3000-\u30ff\uff00-\uffef]/u;

export function assertEnglish(text: string, label = "") {
  const found = text.split("\n").filter((l) => JAPANESE.test(l));
  assert.deepEqual(found, [], `${label}\n日本語が残っています:\n${text}`);
}

const HOME = mkdtempSync(join(tmpdir(), "snpa-en-home-"));
/** cwd がどこでも、tsx を読めるようにする */
export const TSX = import.meta.resolve("tsx");

/** 認証情報と利用者の設定を持ち込まない、英語の環境 */
export function englishEnv(over: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, SNPA_LANG: "en", LC_ALL: "C", HOME };
  for (const name of ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "GITHUB_TOKEN", "GH_TOKEN", "FORCE_COLOR"]) delete env[name];
  for (const who of ["AUTHOR", "COMMITTER"]) Object.assign(env, { [`GIT_${who}_NAME`]: "t", [`GIT_${who}_EMAIL`]: "t@example.com" });
  return { ...env, ...over };
}

export interface Result {
  code: number | null;
  out: string;
  err: string;
}

/** node を動かす。テストの側で偽のサーバーを動かせるよう、待っている間も止まらない */
export function node(args: string[], { cwd = tmpdir(), env = {}, input = "" }: { cwd?: string; env?: Record<string, string>; input?: string } = {}): Promise<Result> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd, env: englishEnv(env), timeout: 30_000 });
    let out = "";
    let err = "";
    child.stdout.setEncoding("utf8").on("data", (d) => (out += d));
    child.stderr.setEncoding("utf8").on("data", (d) => (err += d));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, out, err }));
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

/** 終了コードを確かめ、出力に日本語が無いことと、parts が含まれることを確かめる */
export function expectEnglish(r: Result, code: number, ...parts: (string | RegExp)[]) {
  const text = r.out + r.err;
  assert.equal(r.code, code, text);
  assert.ok(text.trim(), "何も出力していません");
  assertEnglish(text);
  for (const part of parts) {
    if (typeof part === "string") assert.ok(text.includes(part), `${part} がありません:\n${text}`);
    else assert.match(text, part);
  }
}
