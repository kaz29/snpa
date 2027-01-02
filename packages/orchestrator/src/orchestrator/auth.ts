/*
 * プロジェクトごとの認証情報（設定の auth。docs/orchestrator.md「認証情報」）。
 * 子プロセスと GitHub の要求には、ここで作る環境変数を使う。process.env は書き換えない。
 */
import { t } from "@snpa/common";
import type { Config } from "./config.js";

type Auth = Config["auth"];

/** auth の項目と、その値を子プロセスに渡すときの名前 */
const FIELDS = {
  githubTokenEnv: "GITHUB_TOKEN",
  claudeOauthTokenEnv: "CLAUDE_CODE_OAUTH_TOKEN",
  anthropicApiKeyEnv: "ANTHROPIC_API_KEY",
} as const;
type Field = keyof typeof FIELDS;

/** gh が GITHUB_TOKEN より優先したり、GHES で使ったりする変数。専用のトークンを指定したら渡さない */
const OTHER_GITHUB = ["GH_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"];

/** claude が、OAuth のトークンや API キーより優先する変数。Claude の認証情報を指定したら渡さない */
const OTHER_CLAUDE = [
  "ANTHROPIC_AUTH_TOKEN",
  ...["BEDROCK", "VERTEX", "FOUNDRY", "ANTHROPIC_AWS", "ANTHROPIC_GOOGLE_CLOUD", "MANTLE"].map((provider) => `CLAUDE_CODE_USE_${provider}`),
];

/** Copilot の認証情報。自作のコマンドが使えるように、取り除いたトークンと同じ値でも残すが、ほかの別名を残す理由にはしない */
export const COPILOT_TOKEN = "COPILOT_GITHUB_TOKEN";

/** GitHub の認証情報が入る、決まった名前の変数 */
export const GITHUB_TOKENS = [FIELDS.githubTokenEnv, ...OTHER_GITHUB];

/** 認証情報の値が入る、決まった名前の変数 */
const CREDENTIALS = [...Object.values(FIELDS), ...OTHER_GITHUB, "ANTHROPIC_AUTH_TOKEN"];

/** これより短い値は認証情報と見なさない。`1` のような値で、関係のない変数まで取り除かないため */
const MIN_CREDENTIAL_LENGTH = 8;

/** names の変数に入っている認証情報の値。末尾の改行などの違いは無視する */
const credentialValues = (env: NodeJS.ProcessEnv, names: string[]): Set<string> =>
  new Set(names.map((n) => env[n]?.trim() ?? "").filter((v) => v.length >= MIN_CREDENTIAL_LENGTH));

/** names の変数と、それらと同じ値の別の変数を除いた環境変数。keep の変数は残す */
export function withoutCredentials(base: NodeJS.ProcessEnv, names: string[], keep: string[] = []): NodeJS.ProcessEnv {
  const values = credentialValues(base, names);
  return Object.fromEntries(Object.entries(base).filter(([name, value]) => keep.includes(name) || (!names.includes(name) && !values.has(value?.trim() ?? ""))));
}

/** 完了の hook に渡す環境変数。認証情報は名前だけで除き、値は比べない（同じ値でも、別の名前なら hook 用に渡せる） */
export function hookEnv(authNames: string[], base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const removed = new Set([...CREDENTIALS, ...authNames]);
  return Object.fromEntries(Object.entries(base).filter(([name]) => !removed.has(name)));
}

export interface AuthEntry {
  field: Field;
  /** auth に書かれた、値の入った環境変数の名前 */
  variable: string;
  /** 子プロセスに渡すときの名前 */
  target: string;
}

export const authEntries = (auth: Auth): AuthEntry[] =>
  (Object.keys(FIELDS) as Field[]).flatMap((field) => {
    const variable = auth?.[field];
    return variable === undefined ? [] : [{ field, variable, target: FIELDS[field] }];
  });

/** 指定されているのに、環境変数が無いか空のもの */
export const missingAuth = (auth: Auth, base: NodeJS.ProcessEnv): AuthEntry[] => authEntries(auth).filter((e) => !base[e.variable]);

export const missingAuthMessage = ({ field, variable }: AuthEntry): string =>
  t(`auth.${field} に指定した環境変数 ${variable} が、未設定か空です。起動する環境に設定してください（共通の認証情報は使いません）`, `The environment variable ${variable} specified in auth.${field} is unset or empty. Set it in the environment you start from (the shared credentials are not used)`);

/** GitHub のトークンが入っている環境変数の名前。利用者に見せる文に使う */
export const githubTokenName = (auth: Auth): string => auth?.githubTokenEnv ?? FIELDS.githubTokenEnv;

/**
 * 1 つのプロジェクトの子プロセスに渡す環境変数。authNames は、一緒に動かす全プロジェクトの auth に書かれた名前。
 * それらは取り除き、このプロジェクトの値だけを決まった名前で渡す。指定した値が無くても、共通の値には戻さない。
 * 取り除いた値は、別の名前でも渡さない。
 */
export function projectEnv(auth: Auth, authNames: string[], base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = namedEnv(auth, authNames, base);
  for (const name of aliasesOf(env, authNames, base)) delete env[name];
  return env;
}

/** 取り除いた認証情報と同じ値なので、projectEnv が渡さない変数の名前 */
export const droppedAliases = (auth: Auth, authNames: string[], base: NodeJS.ProcessEnv = process.env): string[] =>
  aliasesOf(namedEnv(auth, authNames, base), authNames, base);

/** hook は、hooks.review があるときに、そのコマンドに渡す環境変数（hookEnv）。名前だけで除くので、別名が渡ることがある */
export function droppedAliasMessage(names: string[], hook: NodeJS.ProcessEnv = {}): string {
  const passed = names.filter((n) => hook[n] !== undefined);
  const note = passed.length ? t(`。ただし、hooks.review のコマンドには、${passed.join("、")} を渡します。渡したくなければ、起動する環境から外してください`, `. However, ${passed.join(", ")} is passed to the hooks.review command. If you do not want that, remove it from the environment you start from`) : "";
  return t(`環境変数 ${names.join("、")} は、このプロジェクトでは使わない認証情報と同じ値なので、子プロセスに渡しません。git の credential helper からも見えません。clone や push の認証に使っているなら、helper が別の認証情報を読むように設定してください。スタックの registries や composerAuth で使うなら、読み取りだけができる別の認証情報を設定してください${note}`, `The environment variables ${names.join(", ")} have the same value as credentials this project does not use, so they are not passed to child processes. The git credential helper cannot see them either. If you use them to authenticate clone or push, configure the helper to read other credentials. If you use them in the stack's registries or composerAuth, set other credentials that can only read${note}`);
}

/** env に残った変数のうち、base にあって env では取り除いた認証情報と、同じ値のもの */
function aliasesOf(env: NodeJS.ProcessEnv, authNames: string[], base: NodeJS.ProcessEnv): string[] {
  // このプロジェクトに渡す値の別名は残す。sandbox が、どの認証情報と同じかを示して止める
  const passed = credentialValues(env, CREDENTIALS);
  const removed = credentialValues(base, [...CREDENTIALS, ...authNames]);
  return Object.keys(env).filter((name) => {
    const value = env[name]?.trim() ?? "";
    return name !== COPILOT_TOKEN && removed.has(value) && !passed.has(value);
  });
}

/** 名前だけを見て作った、子プロセスの環境変数 */
function namedEnv(auth: Auth, authNames: string[], base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...base };
  for (const name of authNames) delete env[name];
  // 共通の値は、ほかのプロジェクトの auth に同じ名前が書かれていても、指定の無いプロジェクトには渡す
  for (const name of Object.values(FIELDS)) if (base[name] !== undefined) env[name] = base[name];

  const entries = authEntries(auth);
  if (auth?.githubTokenEnv !== undefined) {
    for (const name of [FIELDS.githubTokenEnv, ...OTHER_GITHUB]) delete env[name];
  }
  if (auth?.claudeOauthTokenEnv !== undefined || auth?.anthropicApiKeyEnv !== undefined) {
    for (const name of [FIELDS.claudeOauthTokenEnv, FIELDS.anthropicApiKeyEnv, ...OTHER_CLAUDE]) delete env[name];
  }
  for (const { variable, target } of entries) if (base[variable]) env[target] = base[variable];
  return env;
}
