/*
 * プロジェクトごとの認証情報（設定の auth。docs/orchestrator.md「認証情報」）。
 * 子プロセスと GitHub の要求には、ここで作る環境変数を使う。process.env は書き換えない。
 */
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
  `auth.${field} に指定した環境変数 ${variable} が、未設定か空です。起動する環境に設定してください（共通の認証情報は使いません）`;

/** GitHub のトークンが入っている環境変数の名前。利用者に見せる文に使う */
export const githubTokenName = (auth: Auth): string => auth?.githubTokenEnv ?? FIELDS.githubTokenEnv;

/**
 * 1 つのプロジェクトの子プロセスに渡す環境変数。authNames は、一緒に動かす全プロジェクトの auth に書かれた名前。
 * それらは取り除き、このプロジェクトの値だけを決まった名前で渡す。指定した値が無くても、共通の値には戻さない。
 */
export function projectEnv(auth: Auth, authNames: string[], base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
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
