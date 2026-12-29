/**
 * 配布物を変えたのに、公開済みの版から version を上げていなければ、終了コード 1 で止める。
 * 使い方: node packages/cli/scripts/check-version.ts <変更前のコミット>
 * .github/workflows/version.yml が、依存を入れずに Node.js だけで動かす。使えるのは標準の機能と、消すだけで済む型の構文だけ
 */
import { execFileSync } from "node:child_process";

const MANIFEST = "packages/cli/package.json";
/** 配布物の中身になるもの（build.ts）。README も入るが、直すたびに公開し直すほどではないので含めない */
const SHIPPED = /^(packages\/[^/]+\/src\/|stacks\/|packages\/cli\/scripts\/build\.ts$|\.claude\/skills\/snpa-watch\/)/;

const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" });
const manifestAt = (commit: string) => JSON.parse(git("show", `${commit}:${MANIFEST}`));

/** 使う人に影響する項目だけを比べる */
const relevant = ({ version, scripts, devDependencies, ...rest }: Record<string, unknown>) => JSON.stringify(rest);

function fail(message: string): never {
  console.error(message);
  // GitHub の画面に出す。改行は %0A で書く決まり
  if (process.env.GITHUB_ACTIONS) console.log(`::error::${message.replaceAll("%", "%25").replaceAll("\n", "%0A")}`);
  process.exit(1);
}

type Version = [number, number, number];
const parse = (text: string): Version | null => {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(text);
  return m && [Number(m[1]), Number(m[2]), Number(m[3])];
};
const compare = (a: Version, b: Version) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

const base = process.argv[2];
if (!base) fail("usage: node packages/cli/scripts/check-version.ts <変更前のコミット>");

const changed = git("diff", "--name-only", "--no-renames", "-z", base, "HEAD").split("\0").filter((path) => SHIPPED.test(path));
const manifest = manifestAt("HEAD");
if (relevant(manifestAt(base)) !== relevant(manifest)) changed.push(MANIFEST);
if (!changed.length) {
  console.log("配布物は変わりません");
  process.exit(0);
}

const released = git("tag", "--list", "v*").split("\n").map((tag) => parse(tag.slice(1))).filter((v) => v !== null).sort(compare).at(-1);
if (!released) fail("公開済みの版が分かりません。タグ vX.Y.Z を取得してから、もう一度実行してください");
const current = parse(manifest.version);
if (!current) fail(`${MANIFEST} の version は X.Y.Z の形にしてください: ${manifest.version}`);
if (compare(current, released) <= 0) {
  fail([
    `配布物が変わるのに、version（${manifest.version}）が、公開済みの ${released.join(".")} より新しくなっていません`,
    `${MANIFEST} の version を上げてください。あえて上げないなら、PR に skip-version ラベルを付けてください`,
    "変わったもの:",
    ...changed.slice(0, 10).map((path) => `- ${path}`),
    ...(changed.length > 10 ? [`- ほか ${changed.length - 10} 件`] : []),
  ].join("\n"));
}
console.log(`version は ${manifest.version} です（公開済みは ${released.join(".")}）`);
