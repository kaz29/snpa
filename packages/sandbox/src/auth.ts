/** コンテナ内の Claude CLI に渡せる認証情報の環境変数。先にあるものを優先する。 */
export const AUTH_ENV = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"] as const;
export type AuthEnv = (typeof AUTH_ENV)[number];

/**
 * 使う認証情報の変数名を選ぶ。無ければ null。
 * 両方あるときはサブスクリプションのトークンにする。両方渡すと Claude CLI は API キーを使い、気づかないうちに従量課金になるため、
 * コンテナには選んだものだけを渡す。
 */
export const selectAuth = (env: NodeJS.ProcessEnv): AuthEnv | null => AUTH_ENV.find((name) => env[name]) ?? null;

/**
 * 作業用コンテナに渡さない認証情報の変数（D25）。registries と composerAuth には、この名前も、同じ値の別の変数も使えない。
 * GitHub のものは書き込みができ、Claude のものは料金がかかる
 */
export const HOST_CREDENTIAL_ENV: readonly string[] = [
  ...AUTH_ENV, "ANTHROPIC_AUTH_TOKEN", "GITHUB_TOKEN", "GH_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "COPILOT_GITHUB_TOKEN",
];

/** 変数 name の値が、渡さない認証情報と同じなら、その説明を返す。値は含めない。末尾の改行などの違いは無視する */
export function sameValueProblem(env: NodeJS.ProcessEnv, name: string): string | null {
  const value = env[name]?.trim();
  if (!value) return null;
  const same = HOST_CREDENTIAL_ENV.filter((k) => env[k]?.trim() === value);
  if (same.length === 0) return null;
  return `環境変数 ${name} の値が、${same.join("、")} と同じです。作業用コンテナの中の AI が読めるので、読み取りだけができる別の認証情報を設定してください`;
}
