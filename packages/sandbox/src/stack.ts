import { readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { z } from "zod";
import { AUTH_ENV } from "./auth.js";
import { EGRESS_ENV } from "./egress.js";

/** このリポジトリの stacks/。対象リポジトリに置くと、コンテナ内の AI が自分の実行条件を書き換えられる */
export const DEFAULT_STACKS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../../../stacks");

const Text = z.string().trim().min(1);
/** 親を指す `..` や、clone 全体を覆う `.` を含まない相対パス */
const InnerPath = Text.refine(
  (p) => !isAbsolute(p) && p.split("/").every((s) => s !== "" && s !== "." && s !== ".."),
  "`.` や `..` を含まない相対パスにしてください（末尾の / も不可）",
);

/** 重ねる場所を起動前に決められるよう、`*` は途中の階層だけに使える。`.git` は別に保護する */
const DepDir = InnerPath.refine((p) => !p.includes("**") && !p.split("/").at(-1)!.includes("*"), "`*` は途中の階層にだけ使えます（`**` は不可）")
  .refine((p) => !p.split("/").includes(".git"), ".git は指定できません");
/** CLI が決めるものと、秘密情報 */
const RESERVED_ENV: string[] = ["HOME", "DISABLE_AUTOUPDATER", "ANTHROPIC_AUTH_TOKEN", ...AUTH_ENV, ...Object.keys(EGRESS_ENV)];
const Env = z.record(
  z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "環境変数の名前が不正です").refine((k) => !RESERVED_ENV.includes(k), "この環境変数は指定できません"),
  z.string(),
);

/** IP アドレスや `localhost`、`*` は使えない。末尾を英字で始まる名前に限るので、10 進や 16 進で書いた IP アドレスも通らない */
const Host = Text.toLowerCase().refine(
  (h) => h.length <= 253 && /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/.test(h),
  "`registry.npmjs.org` のようなホスト名だけを書いてください（URL、ポート、IP アドレス、`*` は不可）",
);

/** stacks/<name>/stack.yaml。書き間違いに気づけるよう、知らない項目はエラーにする。 */
export const Stack = z.strictObject({
  /** コンテナのイメージ */
  image: Text,
  /** 依存のインストールなど、フローの前に順に実行するコマンド */
  setup: z.array(Text).default([]),
  test: Text,
  lint: Text.optional(),
  /** named volume を重ねるディレクトリ（clone からの相対パス。途中の階層に `*` 可） */
  depDirs: z.array(DepDir).default([]),
  /** 内容が変わったら setup をやり直すファイル（clone からの相対パス）。空なら毎回 setup を実行する */
  lockfiles: z.array(InnerPath).default([]),
  /** コンテナから通信してよい宛先（HTTPS のみ）。Claude の API は書かなくてよい */
  allowHosts: z.array(Host).default([]),
  /** コンテナ全体に渡す環境変数。秘密情報は書かない */
  env: Env.default({}),
  /** フェーズごとのプロンプト（スタックのディレクトリからの相対パス）。省略したフェーズは標準のものを使う */
  prompts: z
    .strictObject({ spec_analysis: InnerPath, test_impl: InnerPath, prod_impl: InnerPath, review: InnerPath })
    .partial()
    .default({}),
  /** 規約のファイル（スタックのディレクトリからの相対パス） */
  conventions: InnerPath.optional(),
  reviewPoints: z.array(Text).default([]),
});
export type Stack = z.infer<typeof Stack>;

export type StackResult = { ok: true; stack: Stack } | { ok: false; errors: string[] };

/** スタック名（ディレクトリ名）を名前順に返す。 */
export function listStacks(stacksDir: string): string[] {
  return readdirSync(stacksDir)
    .filter((name) => !name.startsWith(".") && statSync(join(stacksDir, name), { throwIfNoEntry: false })?.isDirectory())
    .sort();
}

/** スタック定義を読んで検証する。参照しているファイルがあることも確かめる。 */
export function loadStack(stacksDir: string, name: string): StackResult {
  // 名前は issue のラベルからも来るので、stacksDir の外を指せないようにする
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
    return { ok: false, errors: [`スタック名が不正です: ${JSON.stringify(name)}（英数字で始まり、[A-Za-z0-9._-] のみ）`] };
  }
  const dir = join(stacksDir, name);
  let raw: unknown;
  try {
    raw = parse(readFileSync(join(dir, "stack.yaml"), "utf8"));
  } catch (e) {
    return { ok: false, errors: [`stack.yaml を読めません: ${(e as Error).message.trim()}`] };
  }
  const parsed = Stack.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, errors: parsed.error.issues.map((i) => `${i.path.join(".") || "(全体)"}: ${i.message}`) };
  }
  const stack = parsed.data;
  const files: [key: string, path: string][] = Object.entries(stack.prompts).map(([phase, path]) => [`prompts.${phase}`, path]);
  if (stack.conventions) files.push(["conventions", stack.conventions]);
  const errors = files.flatMap(([key, path]) => {
    const problem = checkFile(dir, path);
    return problem ? [`${key}: ${problem}: ${path}`] : [];
  });
  return errors.length ? { ok: false, errors } : { ok: true, stack };
}

function checkFile(dir: string, path: string): string | null {
  try {
    const real = realpathSync(join(dir, path));
    const rel = relative(realpathSync(dir), real);
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return "シンボリックリンクがスタックのディレクトリの外を指しています";
    return statSync(real).isFile() ? null : "ファイルではありません";
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? "ファイルがありません" : `読めません（${(e as Error).message}）`;
  }
}
