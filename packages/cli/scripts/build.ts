/** 配布物（dist/）を作る。pnpm pack の前に必ず動く（prepack）ので、古いものは配られない */
import { copyFileSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { join, resolve } from "node:path";
import { build } from "esbuild";

const cli = resolve(import.meta.dirname, "..");
const dist = join(cli, "dist");
const sandbox = resolve(cli, "../sandbox/src");
const dependencies = Object.keys(JSON.parse(readFileSync(join(cli, "package.json"), "utf8")).dependencies);

rmSync(dist, { recursive: true, force: true });
const { metafile } = await build({
  absWorkingDir: cli,
  entryPoints: ["src/bin.ts"],
  outfile: "dist/snpa.mjs",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  charset: "utf8",
  external: dependencies,
  metafile: true,
  logLevel: "warning",
});

// 取り込むのは自分たちのコードだけ。外のパッケージを取り込むと、ライセンス表示の同梱が要る
const bundled = Object.keys(metafile.inputs).filter((path) => path.split("/").includes("node_modules"));
const undeclared = Object.values(metafile.outputs)
  .flatMap((o) => o.imports)
  .filter((i) => i.external && !isBuiltin(i.path) && !dependencies.includes(i.path))
  .map((i) => i.path);
if (bundled.length || undeclared.length) {
  throw new Error(`packages/cli の dependencies に無いパッケージを使っています:\n${[...bundled, ...undeclared].join("\n")}`);
}

// 実行時に読むファイル。どれも snpa.mjs の隣から探す
for (const name of ["proxy-server.mjs", "egress-server.mjs", "registry-preload.cjs"]) copyFileSync(join(sandbox, name), join(dist, name));
cpSync(resolve(cli, "../../stacks"), join(dist, "stacks"), { recursive: true });

// snpa skill install が書き出すスキル。原本はリポジトリの中で snpa を入れずに使う形なので、入れた snpa を呼ぶ形に直す
const skill = "skills/snpa-watch";
mkdirSync(join(dist, skill), { recursive: true });
writeFileSync(join(dist, skill, "SKILL.md"), readFileSync(resolve(cli, "../../.claude", skill, "SKILL.md"), "utf8").replaceAll("node packages/cli/bin/snpa.mjs", "snpa"));
