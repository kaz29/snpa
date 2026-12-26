/** コンテナ内の Claude CLI に渡せる認証情報の環境変数。先にあるものを優先する。 */
export const AUTH_ENV = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"] as const;
export type AuthEnv = (typeof AUTH_ENV)[number];

/**
 * 使う認証情報の変数名を選ぶ。無ければ null。
 * 両方あるときはサブスクリプションのトークンにする。両方渡すと Claude CLI は API キーを使い、気づかないうちに従量課金になるため、
 * コンテナには選んだものだけを渡す。
 */
export const selectAuth = (env: NodeJS.ProcessEnv): AuthEnv | null => AUTH_ENV.find((name) => env[name]) ?? null;
