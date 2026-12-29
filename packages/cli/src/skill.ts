/**
 * snpa-watch のスキルを書き出す（snpa skill install）。
 * 配布物では、build.ts が作った snpa.mjs の隣の版を、リポジトリの中では原本をそのまま使う。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { plainText } from "@snpa/common";

const USAGE = `usage: snpa skill install [--user] [--force]
  Claude Code のスキル /snpa-watch を、今のディレクトリの .claude/skills/snpa-watch/ に書き出す
  --user   ~/.claude/skills/snpa-watch/ に書き出す
  --force  違う内容の SKILL.md があれば、上書きする`;

const SKILL = "skills/snpa-watch/SKILL.md";

function source(): string {
  const packaged = fileURLToPath(new URL(`./${SKILL}`, import.meta.url));
  return readFileSync(existsSync(packaged) ? packaged : fileURLToPath(new URL(`../../../.claude/${SKILL}`, import.meta.url)), "utf8");
}

/** 無ければ null。読めないものは、無いことにせず例外にする */
function read(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

/** 終了コードを返す。失敗は 1 */
export function skill(argv: string[]): number {
  const fail = (message: string) => {
    console.error(plainText(message));
    return 1;
  };
  let args;
  try {
    args = parseArgs({ args: argv, allowPositionals: true, options: { user: { type: "boolean", default: false }, force: { type: "boolean", default: false }, help: { type: "boolean", short: "h", default: false } } });
  } catch (e) {
    return fail(`${(e as Error).message}\n\n${USAGE}`);
  }
  const { values, positionals: [action, ...extra] } = args;
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  if (action !== "install" || extra.length) return fail(USAGE);

  const path = resolve(values.user ? homedir() : process.cwd(), join(".claude", SKILL));
  try {
    const text = source();
    const current = read(path);
    if (current === text) {
      console.log(`同じ内容があるので、何もしませんでした: ${path}`);
      return 0;
    }
    if (current !== null && !values.force) {
      return fail(`違う内容のファイルがあるので、書きませんでした: ${path}\n上書きするには、--force を付けて実行してください`);
    }
    // 途中で止まっても壊れた SKILL.md が残らないよう、一時ファイルに書いてから置き換える
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, text);
    renameSync(tmp, path);
  } catch (e) {
    return fail(`書き出せませんでした: ${path}\n${(e as Error).message}`);
  }
  console.log(`書き出しました: ${path}`);
  return 0;
}
