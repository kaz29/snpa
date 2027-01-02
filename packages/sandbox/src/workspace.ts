import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, type Stats } from "node:fs";
import { join, sep } from "node:path";
import { CREDENTIAL_URL, t } from "@snpa/common";
import { RunFailure } from "./flow.js";

/* workdir の中身はコンテナ内の AI が書き換えられる。ホスト側で触るときは、リンクで外に出ないか確かめる。 */

const lstat = (p: string): Stats | undefined => lstatSync(p, { throwIfNoEntry: false });

/**
 * depDirs の glob を、clone からの相対パスに展開する。`*` は存在するディレクトリに一致し、隠しディレクトリとリンクは除く。
 * 末尾はまだ無くてもよいが、親が無いものは対象にしない。
 */
export function expandDepDirs(workdir: string, patterns: string[]): string[] {
  const bad = (path: string, why: string) => new RunFailure("DEP_DIR_INVALID", t(`depDirs を使えません: ${path}: ${why}`, `Cannot use depDirs: ${path}: ${why}`), false);
  const found = new Set<string>();
  const walk = (base: string, [segment, ...rest]: string[]): void => {
    if (segment!.includes("*")) {
      const re = new RegExp(`^${segment!.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
      for (const e of readdirSync(join(workdir, base), { withFileTypes: true })) {
        if (e.isDirectory() && !e.name.startsWith(".") && re.test(e.name)) walk(join(base, e.name), rest);
      }
      return;
    }
    const path = join(base, segment!);
    const st = lstat(join(workdir, path));
    if (st?.isSymbolicLink()) throw bad(path, t("シンボリックリンクです", "it is a symbolic link"));
    if (st && !st.isDirectory()) throw bad(path, t("ディレクトリではありません", "not a directory"));
    if (rest.length === 0) found.add(path);
    else if (st) walk(path, rest);
  };
  for (const p of patterns) walk("", p.split("/"));
  return [...found].sort();
}

/** マウント先を先に作る。Docker に作らせると、Linux では root 所有になり、ホスト側で消せない。 */
export function createMountPoints(workdir: string, dirs: string[]): void {
  for (const d of dirs) mkdirSync(join(workdir, d), { recursive: true });
}

/** setup の結果を左右するもののハッシュ。ロックファイルが無いことも内容として扱う。 */
export function setupHash(workdir: string, lockfiles: string[], rest: unknown): string {
  const h = createHash("sha256").update(JSON.stringify(rest));
  const root = realpathSync(workdir);
  for (const f of lockfiles) {
    const path = join(root, f);
    // 通常のファイル以外（リンクや名前付きパイプ）を読むと、外のファイルを読んだり止まったりする
    const readable = lstat(path)?.isFile() && realpathSync(path) === path && path.startsWith(root + sep);
    h.update(`\0${f}\0${readable ? createHash("sha256").update(readFileSync(path)).digest("hex") : "none"}`);
  }
  return h.digest("hex");
}

/** コミットが HEAD の履歴にあるか。clone に無いコミットも「無い」とする。 */
export function isInHistory(workdir: string, sha: string): boolean {
  const r = spawnSync("git", ["merge-base", "--is-ancestor", sha, "HEAD"], { cwd: workdir, encoding: "utf8" });
  if (r.error) throw r.error;
  return r.status === 0;
}

/** コンテナに見せてよい clone か確かめ、リポジトリを見分ける文字列（origin の URL。無ければ workdir）を返す。 */
export function inspectClone(workdir: string): string {
  if (!lstat(join(workdir, ".git"))?.isDirectory()) {
    throw new RunFailure("WORKDIR_INVALID", t(`workdir が通常の clone ではありません（.git がディレクトリではない）: ${workdir}`, `workdir is not a regular clone (.git is not a directory): ${workdir}`), false);
  }
  const config = execFileSync("git", ["config", "--local", "--list", "--null"], { cwd: workdir, encoding: "utf8" })
    .split("\0")
    .filter(Boolean)
    .map((e) => {
      const i = e.indexOf("\n");
      return i < 0 ? { key: e, value: "" } : { key: e.slice(0, i), value: e.slice(i + 1) };
    });
  // .git はコンテナから読める（D11）
  const leak = config.find((c) => CREDENTIAL_URL.test(`${c.key} ${c.value}`) || /^http\..*extraheader$/i.test(c.key));
  if (leak) {
    // キーにも URL が入りうるので、値と同じく表示しない
    throw new RunFailure("CREDENTIAL_IN_CLONE", t("clone の .git/config に認証情報があります。コンテナから読めるので、cloneUrl などから外してください", "The .git/config of the clone contains credentials. It is readable from the container, so remove them from cloneUrl and the like"), false);
  }
  const origin = config.filter((c) => c.key === "remote.origin.url").at(-1)?.value;
  return origin ? origin.replace(/\/+$/, "").replace(/\.git$/, "") : realpathSync(workdir);
}
