import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parse, stringify } from "yaml";
import { z } from "zod";
import { t } from "@snpa/common";
import { HOST_CREDENTIAL_ENV, hostCredentialProblem } from "./auth.js";
import { EGRESS_ALIAS, egressEnv } from "./egress.js";
import { RunFailure } from "./flow.js";
import { SERVICE_LIMITS, WORK_LIMITS, type Limits } from "./limits.js";
import { PROXY_ALIAS } from "./proxy.js";

const here = dirname(fileURLToPath(import.meta.url));
/**
 * 同梱のスタック。配布物では snpa.mjs の隣、リポジトリの中では直下の stacks/。
 * 対象リポジトリに置くと、コンテナ内の AI が自分の実行条件を書き換えられる
 */
export const BUNDLED_STACKS_DIR = [resolve(here, "stacks"), resolve(here, "../../../stacks")].find((dir) => existsSync(dir))!;

const Text = z.string().trim().min(1);
/** 親を指す `..` や、clone 全体を覆う `.` を含まない相対パス */
const InnerPath = Text.refine(
  (p) => !isAbsolute(p) && p.split("/").every((s) => s !== "" && s !== "." && s !== ".."),
  t("`.` や `..` を含まない相対パスにしてください（末尾の / も不可）", "Use a relative path without `.` or `..` (a trailing / is not allowed either)"),
);

/** 重ねる場所を起動前に決められるよう、`*` は途中の階層だけに使える。`.git` は別に保護する */
const DepDir = InnerPath.refine((p) => !p.includes("**") && !p.split("/").at(-1)!.includes("*"), t("`*` は途中の階層にだけ使えます（`**` は不可）", "`*` can only be used in intermediate levels (`**` is not allowed)"))
  .refine((p) => !p.split("/").includes(".git"), t(".git は指定できません", ".git cannot be specified"));
/** CLI が決めるものと、秘密情報 */
const RESERVED_ENV: string[] = ["HOME", "DISABLE_AUTOUPDATER", ...HOST_CREDENTIAL_ENV, ...Object.keys(egressEnv())];
const EnvName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, t("環境変数の名前が不正です", "Invalid environment variable name")).refine((k) => !RESERVED_ENV.includes(k), t("この環境変数は指定できません", "This environment variable cannot be specified"));

/** IP アドレスや `localhost`、`*` は使えない。末尾を英字で始まる名前に限るので、10 進や 16 進で書いた IP アドレスも通らない */
const Host = Text.toLowerCase().refine(
  (h) => h.length <= 253 && /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/.test(h),
  t("`registry.npmjs.org` のようなホスト名だけを書いてください（URL、ポート、IP アドレス、`*` は不可）", "Write only a host name such as `registry.npmjs.org` (no URL, port, IP address, or `*`)"),
);

/** 書き間違えたトークンの値に見える名前。英字と数字の混ざった長い部分は、変数名にはまず無い */
const looksLikeToken = (name: string) =>
  /^(gh[pousr]_|github_pat_|npm_[A-Za-z0-9]{36}$)/.test(name) || name.split("_").some((part) => part.length >= 16 && /\d/.test(part) && /[A-Za-z]/.test(part));
/** 認証情報を入れた環境変数の名前。値は書かせず、エラーの文にも書かれた値を出さない */
const credentialEnv = (forbidden: string) =>
  z
    .string()
    .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, t("認証情報を入れた環境変数の名前だけを書いてください", "Write only the name of the environment variable that holds the credential"))
    .refine((k) => !looksLikeToken(k), t("認証情報の値ではなく、環境変数の名前を書いてください", "Write the name of the environment variable, not the credential value"))
    .refine((k) => !HOST_CREDENTIAL_ENV.includes(k), forbidden);

/** 認証が要る npm レジストリ（docs/registries.md） */
const Registry = z.strictObject({
  scope: z.string().regex(/^@[a-z0-9][a-z0-9._~-]*$/i, t("`@my-org` のようなスコープを書いてください", "Write a scope such as `@my-org`")),
  host: Host,
  tokenEnv: credentialEnv(t("Claude と GitHub の認証情報は、レジストリのトークンにできません", "Claude and GitHub credentials cannot be used as a registry token")),
});
const Registries = z.array(Registry).superRefine((list, ctx) => {
  list.forEach((r, i) => {
    const before = list.slice(0, i);
    if (before.some((b) => b.scope.toLowerCase() === r.scope.toLowerCase())) {
      ctx.addIssue({ code: "custom", path: [i, "scope"], message: t(`同じ scope が 2 回書かれています: ${r.scope}`, `The same scope is written twice: ${r.scope}`) });
    }
    const other = before.find((b) => b.host === r.host && b.tokenEnv !== r.tokenEnv);
    // 項目のエラーがあっても、ここは動く。値かもしれないものは文に出さない
    if (other && ![other.tokenEnv, r.tokenEnv].some(looksLikeToken)) {
      const message = t(
        `同じ host（${r.host}）には、同じ tokenEnv を書いてください: ${other.scope} は ${other.tokenEnv}、${r.scope} は ${r.tokenEnv}`,
        `Write the same tokenEnv for the same host (${r.host}): ${other.scope} uses ${other.tokenEnv}, ${r.scope} uses ${r.tokenEnv}`,
      );
      ctx.addIssue({ code: "custom", path: [i, "tokenEnv"], message });
    }
  });
});

const ComposerEnv = credentialEnv(t("Claude と GitHub の認証情報は、Composer の認証情報にできません", "Claude and GitHub credentials cannot be used as Composer credentials"));
const ComposerHost = Host.refine((h) => h !== "github.com" && !h.endsWith(".github.com"), t("github.com とそのサブドメインは書けません。GitHub は `type: github` で指定してください", "github.com and its subdomains cannot be written. Specify GitHub with `type: github`"));
/** 認証が要る GitHub リポジトリと Composer リポジトリ（docs/decisions/D105-composer-auth.md） */
const ComposerAuthList = z
  .array(
    z.discriminatedUnion(
      "type",
      [
        z.strictObject({ type: z.literal("github"), tokenEnv: ComposerEnv }),
        z.strictObject({ type: z.literal("http-basic"), host: ComposerHost, usernameEnv: ComposerEnv, passwordEnv: ComposerEnv }),
        z.strictObject({ type: z.literal("bearer"), host: ComposerHost, tokenEnv: ComposerEnv }),
      ],
      { error: t("type が github、http-basic、bearer のどれかの項目を書いてください", "Write an item whose type is github, http-basic, or bearer") },
    ),
  )
  .superRefine((list, ctx) => {
    // 項目のエラーがあっても、ここは動く。ホスト名の形でないものは、値かもしれないので文に出さない
    const hostOf = (a: unknown) => Host.safeParse((a as { host?: unknown } | null)?.host).data;
    list.forEach((a, i) => {
      const before = list.slice(0, i);
      if (a?.type === "github" && before.some((b) => b?.type === "github")) {
        ctx.addIssue({ code: "custom", path: [i, "type"], message: t("type: github は 1 つだけ書けます", "type: github can be written only once") });
      }
      const host = hostOf(a);
      if (host !== undefined && before.some((b) => hostOf(b) === host)) {
        ctx.addIssue({ code: "custom", path: [i, "host"], message: t(`同じ host が 2 回書かれています: ${host}`, `The same host is written twice: ${host}`) });
      }
    });
  });

/** 作業用コンテナからつなぐときのホスト名になる */
const ServiceName = z
  .string()
  .regex(/^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/, t("サービス名は、英小文字で始まり、英小文字、数字、`-` だけの 63 文字以内にしてください（末尾の `-` は不可）", "A service name must start with a lowercase letter, contain only lowercase letters, digits, and `-`, and be at most 63 characters (no trailing `-`)"))
  .refine((n) => !["localhost", PROXY_ALIAS, EGRESS_ALIAS].includes(n), t("この名前は CLI が使うので指定できません", "This name is used by the CLI and cannot be specified"));

/** コンテナの上限。小さすぎると何も動かないので、下限を付ける */
const limitFields = {
  memory: Text.toLowerCase().refine((m) => /^[1-9]\d*[mg]$/.test(m) && (m.endsWith("g") || Number.parseInt(m, 10) >= 64), t("`8g` や `512m` のように、整数と単位（m か g）で、64m 以上にしてください", "Use an integer with a unit (m or g), such as `8g` or `512m`, of at least 64m")),
  pids: z.number().int().min(64),
};
const limitsWith = ({ memory, pids }: Limits) =>
  z.strictObject({ memory: limitFields.memory.default(memory), pids: limitFields.pids.default(pids) }).prefault({});

/** スタックの env のキー。COMPOSER_AUTH は composerAuth から作る */
const StackEnvName = EnvName.refine((k) => k !== "COMPOSER_AUTH", t("COMPOSER_AUTH は書けません。認証情報は composerAuth で指定してください", "COMPOSER_AUTH cannot be written. Specify credentials with composerAuth"));

/** テストに必要な DB など（docs/services.md）。継承では丸ごと置き換えるので、既定値を付けてよい */
const Service = z.strictObject({
  image: Text,
  /** サービスのコンテナの中で `sh -c` で繰り返し実行し、0 で終われば起動完了とするコマンド */
  ready: Text,
  /** サービスのコンテナに渡す環境変数。使い捨ての値だけを書く */
  env: z.record(EnvName, z.string()).default({}),
  limits: limitsWith(SERVICE_LIMITS),
});

/** stack.yaml の項目。既定値はここに付けない。付けると、継承するときに、省略した項目が継承元の値を消す */
const fields = {
  /** コンテナのイメージ */
  image: Text,
  /** 依存のインストールなど、フローの前に順に実行するコマンド */
  setup: z.array(Text),
  test: Text,
  lint: Text,
  /** named volume を重ねるディレクトリ（clone からの相対パス。途中の階層に `*` 可） */
  depDirs: z.array(DepDir),
  /** 内容が変わったら setup をやり直すファイル（clone からの相対パス）。空なら毎回 setup を実行する */
  lockfiles: z.array(InnerPath),
  /** コンテナから通信してよい宛先（HTTPS のみ）。Claude の API は書かなくてよい */
  allowHosts: z.array(Host),
  /** 認証が要る npm レジストリ。host は allowHosts に書かなくても通信を許可する */
  registries: Registries,
  /** 認証が要る場所から Composer で取得するための認証情報。宛先は allowHosts に書かなくても通信を許可する */
  composerAuth: ComposerAuthList,
  /** コンテナ全体に渡す環境変数。秘密情報は書かない */
  env: z.record(StackEnvName, z.string()),
  /** 作業用コンテナが使えるメモリとプロセス数の上限 */
  limits: z.strictObject(limitFields).partial(),
  /** テストに必要な DB など。キーがホスト名になる */
  services: z.record(ServiceName, Service),
  /** フェーズごとのプロンプト（書いたスタックのディレクトリからの相対パス）。省略したフェーズは標準のものを使う */
  prompts: z.strictObject({ spec_analysis: InnerPath, test_impl: InnerPath, prod_impl: InnerPath, review: InnerPath }).partial(),
  /** 規約のファイル（書いたスタックのディレクトリからの相対パス） */
  conventions: InnerPath,
  reviewPoints: z.array(Text),
};

/** <置き場>/<name>/stack.yaml。書き間違いに気づけるよう、知らない項目はエラーにする。 */
export const Stack = z.strictObject({
  ...fields,
  setup: fields.setup.default([]),
  lint: fields.lint.optional(),
  depDirs: fields.depDirs.default([]),
  lockfiles: fields.lockfiles.default([]),
  allowHosts: fields.allowHosts.default([]),
  registries: fields.registries.default([]),
  composerAuth: fields.composerAuth.default([]),
  env: fields.env.default({}),
  limits: limitsWith(WORK_LIMITS),
  services: fields.services.default({}),
  prompts: fields.prompts.default({}),
  conventions: fields.conventions.optional(),
  reviewPoints: fields.reviewPoints.default([]),
});
export type Stack = z.infer<typeof Stack>;

/** `extends` のある stack.yaml。すべて省略でき、無くてもよい項目は null で外せる */
const DerivedStack = z
  .strictObject({
    ...fields,
    lint: fields.lint.nullable(),
    env: z.record(StackEnvName, z.string().nullable()),
    limits: z.strictObject({ memory: limitFields.memory.nullable(), pids: limitFields.pids.nullable() }).partial(),
    services: z.record(ServiceName, Service.nullable()),
    prompts: z.strictObject({
      spec_analysis: InnerPath.nullable(), test_impl: InnerPath.nullable(), prod_impl: InnerPath.nullable(), review: InnerPath.nullable(),
    }).partial(),
    conventions: fields.conventions.nullable(),
  })
  .partial()
  .extend({ extends: Text });

/** 使う定義の場所と出所 */
export interface StackSource {
  name: string;
  /** 定義のディレクトリ（絶対パス） */
  dir: string;
  origin: "user" | "bundled";
  /** 利用者のもので、同名の同梱のスタックがある */
  overrides: boolean;
  /** 継承元（同梱のスタック）。定義を読むまでは分からないので、listStacks の結果には無い */
  base?: { name: string; dir: string };
}

/** 参照するファイル。キーは `conventions` か `prompts.<フェーズ>` */
type FileKey = "conventions" | `prompts.${keyof Stack["prompts"]}`;

export interface LoadedStack {
  ok: true;
  /** 継承後の定義 */
  stack: Stack;
  source: StackSource;
  /** 参照するファイルの絶対パス。継承すると、読む場所が項目ごとに違う */
  files: Partial<Record<FileKey, string>>;
  /** 書かれていた項目が、どちらの定義のものか。`env`、`limits`、`services`、`prompts` はキーごと（`env.CI`）。removed は null で外したもの。無ければ既定値 */
  origins: Record<string, "own" | "base" | "removed">;
}

/** source は、定義が見つからなければ無い */
export type StackResult = LoadedStack | { ok: false; errors: string[]; source?: StackSource };

/** 利用者の置き場。省略時は ~/.snpa/stacks */
const userStacksDir = (stacksDir?: string) => stacksDir ?? join(homedir(), ".snpa", "stacks");

/**
 * 使えるスタックを名前順に返す。同名なら利用者のものを優先する。
 * stacksDir は利用者の置き場。指定した場所が無ければ例外を投げる（既定の場所は、無くてもよい）。
 */
export function listStacks(stacksDir?: string): StackSource[] {
  const bundled = stackNames(BUNDLED_STACKS_DIR);
  const sources = new Map(bundled.map((name) => [name, { name, dir: join(BUNDLED_STACKS_DIR, name), origin: "bundled", overrides: false } as StackSource]));
  const userDir = userStacksDir(stacksDir);
  let names: string[] = [];
  try {
    names = stackNames(userDir);
    if (realpathSync(userDir) === realpathSync(BUNDLED_STACKS_DIR)) names = []; // 同梱の置き場そのもの
  } catch (e) {
    if (stacksDir !== undefined || (e as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new Error(t(`スタック定義の場所を読めません: ${userDir}: ${(e as Error).message}`, `Cannot read the stack definitions directory: ${userDir}: ${(e as Error).message}`));
    }
  }
  for (const name of names) sources.set(name, { name, dir: resolve(userDir, name), origin: "user", overrides: sources.has(name) });
  return [...sources.values()].sort((a, b) => (a.name < b.name ? -1 : 1));
}

function stackNames(dir: string): string[] {
  return readdirSync(dir).filter((name) => {
    if (name.startsWith(".")) return false;
    const path = join(dir, name);
    // 切れたリンクも残してエラーにする。除くと、気づかずに同名の同梱のスタックで動く
    return statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? lstatSync(path).isSymbolicLink();
  });
}

/** 出所の表示 */
export function originLabel({ origin, overrides, base }: StackSource): string {
  if (origin === "bundled") return t("同梱", "bundled");
  const notes = [...(overrides ? [t("同梱を上書き", "overrides bundled")] : []), ...(base ? [t(`${base.name} を継承`, `extends ${base.name}`)] : [])];
  return notes.length ? t(`利用者（${notes.join("、")}）`, `user (${notes.join(", ")})`) : t("利用者", "user");
}

/** 定義を使えない理由。どの定義のことかが分かるよう、出所とパスを付ける */
export const describeStackErrors = ({ errors, source }: StackResult & { ok: false }) =>
  [...(source ? [`${originLabel(source)} ${source.dir}`] : []), ...errors.map((e) => `- ${e}`)].join("\n");

/** スタック定義を探し、読んで検証する。参照しているファイルがあることも確かめる。利用者の定義が不正でも、同梱には切り替えない。 */
export function loadStack(stacksDir: string | undefined, name: string): StackResult {
  // 名前は issue のラベルからも来るので、置き場の外を指せないようにする
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
    return { ok: false, errors: [t(`スタック名が不正です: ${JSON.stringify(name)}（英数字で始まり、[A-Za-z0-9._-] のみ）`, `Invalid stack name: ${JSON.stringify(name)} (must start with a letter or digit and use only [A-Za-z0-9._-])`)] };
  }
  let source: StackSource | undefined;
  try {
    source = listStacks(stacksDir).find((s) => s.name === name);
  } catch (e) {
    return { ok: false, errors: [(e as Error).message] };
  }
  if (!source) {
    const userDir = resolve(userStacksDir(stacksDir));
    return { ok: false, errors: [t(`スタックがありません（探した場所: ${userDir}、${BUNDLED_STACKS_DIR}）`, `Stack not found (searched: ${userDir}, ${BUNDLED_STACKS_DIR})`)] };
  }
  const own = readYaml(source.dir);
  if (!own.ok) return { ok: false, source, errors: own.errors };
  if (!isMap(own.raw) || !("extends" in own.raw)) return resolveStack(source, own.raw);
  if (source.origin === "bundled") return { ok: false, source, errors: [t("extends: 同梱のスタックでは使えません", "extends: cannot be used in a bundled stack")] };

  const derived = DerivedStack.safeParse(own.raw);
  if (!derived.success) return { ok: false, source, errors: issuesOf(derived.error) };
  const { extends: baseName, ...overlay } = derived.data;
  // 同名の利用者のスタックがあっても、継承元は常に同梱から探す
  const bundled = stackNames(BUNDLED_STACKS_DIR).sort();
  if (!bundled.includes(baseName)) {
    const reason = listStacks(stacksDir).some((s) => s.name === baseName) ? t("利用者のスタックは継承できません", "a user stack cannot be extended") : t("継承元がありません", "the base stack does not exist");
    return { ok: false, source, errors: [t(`extends: ${reason}: ${baseName}（継承できるのは同梱のスタックだけ: ${bundled.join("、")}）`, `extends: ${reason}: ${baseName} (only bundled stacks can be extended: ${bundled.join(", ")})`)] };
  }
  const base = { name: baseName, dir: join(BUNDLED_STACKS_DIR, baseName) };
  source = { ...source, base };
  const inherited = readYaml(base.dir);
  // 継承元の誤りを、利用者の定義の誤りと取り違えないよう、先に単独で検証する
  const parsed = inherited.ok ? Stack.safeParse(inherited.raw) : undefined;
  if (!inherited.ok || !parsed?.success) {
    const errors = inherited.ok ? issuesOf(parsed!.error!) : inherited.errors;
    return { ok: false, source, errors: errors.map((e) => t(`継承元 ${base.name}: ${e}`, `base ${base.name}: ${e}`)) };
  }
  return resolveStack(source, overlay, inherited.raw as Record<string, unknown>);
}

/** run で使うスタックを読む。使えないか、env に認証情報が書かれていれば、再試行しない失敗にする。 */
export function loadStackForRun(stacksDir: string | undefined, name: string, env: NodeJS.ProcessEnv = process.env): LoadedStack {
  const loaded = loadStack(stacksDir, name);
  if (!loaded.ok) throw new RunFailure("STACK_INVALID", t(`スタック定義を使えません: ${name}\n${describeStackErrors(loaded)}`, `Cannot use the stack definition: ${name}\n${describeStackErrors(loaded)}`), false);
  const problems = stackEnvProblems(loaded.stack, env);
  if (problems.length) {
    const detail = describeStackErrors({ ok: false, errors: problems, source: loaded.source });
    throw new RunFailure("STACK_INVALID", t(`スタック定義を使えません: ${name}\n${detail}`, `Cannot use the stack definition: ${name}\n${detail}`), false);
  }
  return loaded;
}

/** これより短い値は認証情報と見なさない。`CI: "1"` のような値が、偶然同じになることがある */
const MIN_CREDENTIAL_LENGTH = 8;

/** スタックとサービスの env に書かれた、作業用コンテナに渡さない認証情報の説明。値は含めない */
export function stackEnvProblems({ env: own, services }: Pick<Stack, "env" | "services">, env: NodeJS.ProcessEnv): string[] {
  const maps = [["env", own], ...Object.entries(services).map(([name, s]) => [`services.${name}.env`, s.env])] as [string, Record<string, string>][];
  return maps.flatMap(([path, map]) => Object.entries(map).flatMap(([key, value]) => {
    if (value.trim().length < MIN_CREDENTIAL_LENGTH) return [];
    return hostCredentialProblem(env, `${path}.${key}`, value) ?? [];
  }));
}

type Yaml = { ok: true; raw: unknown } | { ok: false; errors: string[] };
function readYaml(dir: string): Yaml {
  try {
    return { ok: true, raw: parse(readFileSync(join(dir, "stack.yaml"), "utf8")) };
  } catch (e) {
    return { ok: false, errors: [t(`stack.yaml を読めません: ${(e as Error).message.trim()}`, `Cannot read stack.yaml: ${(e as Error).message.trim()}`)] };
  }
}

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const issuesOf = (error: z.ZodError) => error.issues.map((i) => {
  // キーが不正なときの理由は、内側にある
  const message = i.code === "invalid_key" ? i.issues.map((k) => k.message).join(t("、", ", ")) : i.message;
  return `${i.path.join(".") || t("(全体)", "(root)")}: ${message}`;
});
/** キー単位で上書きする項目。ほかは項目ごと置き換える。サービスの中までは重ねない（MySQL を PostgreSQL に替えたときに `MYSQL_…` が残る） */
const isKeyed = (key: string) => key === "env" || key === "limits" || key === "services" || key === "prompts";

/** 継承元に重ね、既定値を入れて検証し、参照しているファイルを確かめる（export はテスト用） */
export function resolveStack(source: StackSource, own: unknown, base: Record<string, unknown> = {}): StackResult {
  const origins: LoadedStack["origins"] = {};
  const overlay = (to: Record<string, unknown>, from: Record<string, unknown>, origin: "own" | "base", prefix = "") => {
    for (const [key, value] of Object.entries(from)) {
      if (!prefix && isKeyed(key) && isMap(value)) {
        overlay((to[key] ??= {}) as Record<string, unknown>, value, origin, `${key}.`);
      } else if (value === null && source.base) {
        delete to[key];
        origins[prefix + key] = "removed";
      } else {
        to[key] = value;
        origins[prefix + key] = origin;
      }
    }
    return to;
  };
  const parsed = Stack.safeParse(isMap(own) ? overlay(overlay({}, base, "base"), own, "own") : own);
  if (!parsed.success) return { ok: false, source, errors: issuesOf(parsed.error) };
  const stack = parsed.data;

  const files: LoadedStack["files"] = {};
  const errors: string[] = [];
  const paths = [...Object.entries(stack.prompts).map(([phase, path]) => [`prompts.${phase}`, path]), ["conventions", stack.conventions]] as [FileKey, string | undefined][];
  for (const [key, path] of paths) {
    if (path === undefined) continue;
    // 書いた側のディレクトリから読む
    const dir = origins[key] === "base" ? source.base!.dir : source.dir;
    const problem = checkFile(dir, path);
    if (problem) errors.push(`${key}: ${problem}: ${path}`);
    files[key] = join(dir, path);
  }
  return errors.length ? { ok: false, source, errors } : { ok: true, source, stack, files, origins };
}

/** 継承後の定義を、項目ごとの出所をコメントで付けた YAML にする */
export function formatStack({ stack, source, origins }: LoadedStack): string {
  const own = source.origin === "user" ? t("利用者", "user") : t("同梱", "bundled");
  const lines = [`# ${source.name}: ${originLabel(source)} ${source.dir}`];
  if (source.base) lines.push(t(`# 継承元: 同梱 ${source.base.dir}`, `# base: bundled ${source.base.dir}`));
  const put = (path: string, key: string, value: unknown, indent = "") => {
    const origin = origins[path];
    if (origin === "removed") return void lines.push(t(`${indent}# ${key}: ${own}が外した`, `${indent}# ${key}: removed by ${own}`));
    if (value === undefined) return;
    // 折り返さない。コメントは最初の行の末尾に付けるので、値の途中に入ると壊れる
    const [first, ...rest] = stringify({ [key]: value }, { lineWidth: 0 }).trimEnd().split("\n");
    lines.push(`${indent}${first} # ${origin === "own" ? own : origin === "base" ? t("継承元", "base") : t("既定値", "default")}`, ...rest.map((l) => (l ? indent + l : l)));
  };
  for (const key of Object.keys(fields) as (keyof Stack)[]) {
    const value = stack[key];
    if (!isKeyed(key)) {
      put(key, key, value);
      continue;
    }
    const map = value as Record<string, unknown>;
    const removed = Object.keys(origins).filter((p) => p.startsWith(`${key}.`) && origins[p] === "removed").map((p) => p.slice(key.length + 1));
    if (Object.keys(map).length) lines.push(`${key}:`);
    else if (removed.length) lines.push(`${key}: {}`);
    else put(key, key, map);
    for (const k of [...Object.keys(map), ...removed]) put(`${key}.${k}`, k, map[k], "  ");
  }
  return lines.join("\n");
}

function checkFile(dir: string, path: string): string | null {
  try {
    const real = realpathSync(join(dir, path));
    const rel = relative(realpathSync(dir), real);
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return t("シンボリックリンクがスタックのディレクトリの外を指しています", "a symbolic link points outside the stack directory");
    return statSync(real).isFile() ? null : t("ファイルではありません", "not a file");
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? t("ファイルがありません", "the file does not exist") : t(`読めません（${(e as Error).message}）`, `cannot read (${(e as Error).message})`);
  }
}
