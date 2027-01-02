import { t } from "@snpa/common";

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

const READABLE = t("作業用コンテナの中の AI が読めるので、", "The AI in the work container can read it, so ");

/**
 * value が、作業用コンテナに渡さない認証情報なら、その説明を返す。値は含めない。末尾の改行などの違いは無視する。
 * what は、値のある場所の呼び方
 */
export function hostCredentialProblem(env: NodeJS.ProcessEnv, what: string, value: string | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  const same = HOST_CREDENTIAL_ENV.filter((k) => env[k]?.trim() === trimmed);
  if (same.length) {
    return t(
      `${what} の値が、${same.join("、")} と同じです。${READABLE}読み取りだけができる別の認証情報を設定してください`,
      `The value of ${what} is the same as ${same.join(", ")}. ${READABLE}set a separate read-only credential`,
    );
  }
  // gh の保存先にだけあるトークンは、環境変数と比べても見つからない
  if (trimmed.startsWith("gho_")) {
    return t(
      `${what} の値が gho_ で始まります。gh auth token などの OAuth のトークンは、ふつうリポジトリに書き込めます。${READABLE}読み取りだけができる専用のトークン（GitHub Packages なら、read:packages だけを付けた classic PAT）を設定してください`,
      `The value of ${what} starts with gho_. OAuth tokens such as the one from gh auth token can usually write to repositories. ${READABLE}set a dedicated read-only token (for GitHub Packages, a classic PAT with only read:packages)`,
    );
  }
  return null;
}
