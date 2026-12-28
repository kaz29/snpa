/**
 * 配布物を作り、リポジトリの外の空の場所に `npm install -g` と同じ形で入れてから、渡されたコマンドを実行する。
 * 入れた snpa の入口の絶対パスを、環境変数 SNPA_CLI で渡す。レジストリにつなぐ。
 * SNPA_TGZ に tgz の絶対パスを指定すると、作らずにそれを入れる（release.yml が、公開する tgz そのものを確かめるのに使う）。
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const [command, ...args] = process.argv.slice(2);
if (!command) throw new Error("usage: with-package <command> [args...]");

const dir = realpathSync(mkdtempSync(join(tmpdir(), "snpa-package-")));
let code = 1;
try {
  const run = (bin: string, argv: string[], cwd: string) => execFileSync(bin, argv, { cwd, stdio: ["ignore", "inherit", "inherit"] });
  let tgz = process.env.SNPA_TGZ;
  if (!tgz) {
    run("pnpm", ["pack", "--pack-destination", dir], resolve(import.meta.dirname, ".."));
    tgz = join(dir, readdirSync(dir).find((f) => f.endsWith(".tgz"))!);
  }
  const prefix = join(dir, "global");
  run("npm", ["install", "--global", "--prefix", prefix, "--no-audit", "--no-fund", tgz], dir);
  const entry = join(prefix, "lib/node_modules/@snpa/cli/dist/snpa.mjs");
  code = spawnSync(command, args, { stdio: "inherit", env: { ...process.env, SNPA_CLI: entry } }).status ?? 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
process.exit(code);
