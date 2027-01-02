import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { plainText, t } from "@snpa/common";

/*
 * 指定なしで読む設定（リポジトリの直下の .snpa/config.yaml）の場所と、読んでよいかの確認。
 * 設定の proposer.command と sandbox.cli はホストで実行するので、リポジトリから来た設定は読まない（docs/decisions/D201-init-and-yaml-config.md）
 */

export const DEFAULT_CONFIG = ".snpa/config.yaml";
/** snpa init が runsRoot に書く場所 */
export const RUNS_ROOT = ".snpa/runs";

/** 利用者に見せる文にする。URL の認証情報を伏せ、制御文字を除く */
export const printable = (text: string): string => plainText(text).replace(/(?<=:\/\/)[^\s/'"]*@/g, "***@");

/**
 * 手元のリポジトリを読むだけの git。失敗は例外（status は終了コード、message は stderr）。
 * リポジトリに仕込まれたコマンドを動かさないようにし、エラーの文を見分けられるよう翻訳させない
 */
export function localGit(cwd: string, ...args: string[]): string {
  try {
    return execFileSync("git", ["-c", "core.fsmonitor=false", "-c", "safe.bareRepository=explicit", ...args], {
      cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000, env: { ...process.env, LC_ALL: "C" },
    });
  } catch (e) {
    const { status, stderr, message } = e as Error & { status?: number | null; stderr?: string };
    throw Object.assign(new Error(printable(stderr?.trim() || message)), { status });
  }
}

/** cwd を含むリポジトリの直下。リポジトリの中でなければ例外 */
export const repositoryRoot = (cwd: string): string => localGit(cwd, "rev-parse", "--show-toplevel").replace(/\n$/, "");

/** dir のリポジトリで追跡している、path（とその下）のファイル。macOS のように大文字と小文字を区別しない場所でも漏らさない */
const trackedUnder = (dir: string, path: string): string[] =>
  localGit(dir, "ls-files", "-z", "--", `:(literal,icase)${path}`).split("\0").filter(Boolean);

/**
 * dir の中の path の名前。渡した名前と、ディスク上の名前（macOS は .ſnpa も .snpa として開くが、Git の icase では一致しない）。
 * リンク自身の名前が要るので、realpath は使わない。確かめられなければ例外
 */
function namesOf(dir: string, path: string): string[] {
  let actual = "";
  for (const part of path.split("/")) {
    const parent = join(dir, actual);
    const stat = lstatSync(join(parent, part), { throwIfNoEntry: false, bigint: true });
    let name: string | undefined = part;
    if (stat) {
      const entries = readdirSync(parent);
      if (!entries.includes(part)) {
        name = entries.find((e) => {
          const s = lstatSync(join(parent, e), { throwIfNoEntry: false, bigint: true });
          return s?.ino === stat.ino && s.dev === stat.dev;
        });
      }
      if (name === undefined) throw new Error(t(`ディスク上の名前を確かめられません: ${join(parent, part)}`, `Cannot determine the name on disk: ${join(parent, part)}`));
    }
    actual = actual ? `${actual}/${name}` : name;
  }
  return [...new Set([path, actual])];
}

/** path の親のディレクトリ自体（リンクやサブモジュール）か、path（とその下）が追跡されているか */
const isTracked = (root: string, path: string): boolean =>
  namesOf(root, path).some((name) => {
    const target = name.toLowerCase();
    const parent = dirname(target);
    return trackedUnder(root, dirname(name))
      .map((p) => p.toLowerCase())
      .some((p) => p === parent || p === target || p.startsWith(`${target}/`));
  });

/**
 * root の .snpa/config.yaml が、Git に追跡されたものか。.snpa や設定が、追跡されたシンボリックリンクやサブモジュールの場合と、
 * リンクの先が追跡されている場合も含む。確かめられなければ例外
 */
export function isDefaultConfigTracked(root: string): boolean {
  if (isTracked(root, DEFAULT_CONFIG)) return true;
  const path = join(root, DEFAULT_CONFIG);
  if (!existsSync(path)) return false;
  const real = realpathSync.native(path);
  const inner = relative(realpathSync.native(root), real);
  if (inner !== ".." && !inner.startsWith(`..${sep}`) && !isAbsolute(inner) && trackedUnder(root, inner).length > 0) return true;
  try {
    return trackedUnder(dirname(real), basename(real)).length > 0;
  } catch (e) {
    if ((e as Error).message.includes("not a git repository")) return false;
    throw e;
  }
}

/** .snpa 自体（リンクやサブモジュール）か、runsRoot が追跡されているか。確かめられなければ例外 */
export const isRunsRootTracked = (root: string): boolean => isTracked(root, RUNS_ROOT);
