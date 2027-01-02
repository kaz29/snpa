import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after } from "node:test";
import { fileURLToPath } from "node:url";

/* 表示の言語を確かめるテストの共通処理（docs/specs/issue-174.md） */

const SNPA = process.env.SNPA_CLI ?? resolve(fileURLToPath(new URL(".", import.meta.url)), "../../cli/bin/snpa.mjs");

/** ひらがな、カタカナ、漢字、全角の記号と英数字（findUntranslated と同じ範囲） */
export const JAPANESE = /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}\u3000-\u30ff\uff00-\uffef]/u;

/**
 * 日本語が無いことを確かめる。data は、判定から外す文（AI の書いた文、common や sandbox から来る文、利用者の入力）。
 * 空の出力は、確かめたことにならないので失敗にする
 */
export function assertEnglish(text: string, ...data: string[]): void {
  assert.ok(text.trim(), "出力がありません");
  const rest = data.reduce((s, d) => s.replaceAll(d, ""), text);
  const lines = rest.split("\n").filter((l) => JAPANESE.test(l));
  assert.deepEqual(lines, [], `日本語が残っています:\n${text}`);
}

const children: ChildProcess[] = [];
after(() => children.forEach((c) => c.kill("SIGKILL")));

export interface Options {
  cwd?: string;
  env?: Record<string, string | undefined>;
  input?: string;
  lang?: "ja" | "en";
}

/** snpa を別プロセスで動かす。言語の既定は英語 */
export function start(args: string[], { cwd = tmpdir(), env = {}, input, lang = "en" }: Options = {}) {
  const full: NodeJS.ProcessEnv = { ...process.env, SNPA_LANG: lang, NO_COLOR: "1" };
  for (const key of Object.keys(full)) if (key.startsWith("HERDR_")) delete full[key];
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete full[key];
    else full[key] = value;
  }
  const child = spawn(process.execPath, [SNPA, ...args], { cwd, env: full, stdio: ["pipe", "pipe", "pipe"] });
  children.push(child);
  child.stdin!.on("error", () => {});
  child.stdin!.end(input ?? "");
  let stdout = "";
  let stderr = "";
  child.stdout!.setEncoding("utf8").on("data", (d: string) => (stdout += d));
  child.stderr!.setEncoding("utf8").on("data", (d: string) => (stderr += d));
  const done = new Promise<{ code: number | null; out: string; err: string; all: string }>((r) =>
    child.on("close", (code) => r({ code, out: stdout, err: stderr, all: stdout + stderr })),
  );
  const output = () => stdout + stderr;
  /** 出力が条件を満たすまで待つ */
  const until = async (cond: (output: string) => boolean, what: string, ms = 30_000) => {
    for (const limit = Date.now() + ms; !cond(output()); await new Promise((r) => setTimeout(r, 40))) {
      assert.ok(Date.now() < limit && child.exitCode === null, `${what} が出ない（終了コード ${child.exitCode}）:\n${output()}`);
    }
  };
  return { child, done, output, until };
}
export const snpa = (args: string[], opts?: Options) => {
  const p = start(args, opts);
  const timer = setTimeout(() => p.child.kill("SIGKILL"), 60_000);
  return p.done.finally(() => clearTimeout(timer));
};

export const tmp = (prefix = "snpa-i18n-") => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

const REAL_GIT = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();

/**
 * snpa init の対象リポジトリ。origin は github.com のままにして、リモートにつなぐ git のコマンドだけを、
 * PATH に置いた git で手元の bare リポジトリに向ける
 */
export function initTarget({ origin = "https://github.com/octo/demo.git" as string | null, userName = true } = {}) {
  const root = tmp("snpa-i18n-init-");
  const bin = join(root, "bin");
  const home = join(root, "home");
  const work = join(root, "work");
  const remote = join(root, "remote.git");
  for (const dir of [bin, home]) mkdirSync(dir);
  const gitconfig = join(home, ".gitconfig");
  writeFileSync(gitconfig, userName ? "[user]\n\tname = Hanako\n\temail = hanako@example.com\n" : "");
  writeFileSync(join(bin, "git"), `#!/bin/sh
for a in "$@"; do
  case "$a" in
    ls-remote|fetch|push|clone) exec '${REAL_GIT}' -c "url.${remote}.insteadOf=https://github.com/octo/demo.git" "$@" ;;
  esac
done
exec '${REAL_GIT}' "$@"
`, { mode: 0o755 });
  const env: Record<string, string | undefined> = {
    HOME: home, XDG_CONFIG_HOME: join(home, ".config"), GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: "1",
    GIT_CEILING_DIRECTORIES: root, PATH: `${bin}:${process.env.PATH}`,
  };
  for (const key of ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "EMAIL", "GIT_DIR", "GIT_WORK_TREE"]) env[key] = undefined;
  const git = (cwd: string, ...args: string[]) =>
    execFileSync(REAL_GIT, ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, stdio: "pipe" });
  git(root, "init", "-q", "--bare", "-b", "trunk", remote);
  git(root, "init", "-q", "-b", "trunk", work);
  git(work, "commit", "-q", "--allow-empty", "-m", "init");
  git(work, "push", "-q", remote, "HEAD:refs/heads/trunk");
  if (origin !== null) git(work, "remote", "add", "origin", origin);
  return { root, home, work, env, git };
}
