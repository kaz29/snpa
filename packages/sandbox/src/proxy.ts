import { readFileSync } from "node:fs";
import { t } from "@snpa/common";
import type { AuthEnv } from "./auth.js";
import { HELPER_PORT, startHelper, type HelperOptions } from "./helper-container.js";

/** run 専用のネットワークの中での名前 */
export const PROXY_ALIAS = "claude-proxy";
/** 作業用コンテナに渡す仮の値。中継が本物に差し替える */
export const PLACEHOLDER = "snpa-placeholder";

export const PROXY_SOURCE = readFileSync(new URL("./proxy-server.mjs", import.meta.url), "utf8");

/** 中継の標準入力に渡す設定。本物の認証情報を含む */
export function proxyConfig(auth: AuthEnv, env: NodeJS.ProcessEnv = process.env) {
  const secret = env[auth]!;
  const swap = auth === "CLAUDE_CODE_OAUTH_TOKEN" ? { header: "authorization", value: `Bearer ${secret}` } : { header: "x-api-key", value: secret };
  return { upstream: "https://api.anthropic.com", ...swap };
}

/** 作業用コンテナで Claude を動かすときの環境変数。本物の認証情報は含まない */
export const claudeEnv = (auth: AuthEnv): Record<string, string> => ({
  ANTHROPIC_BASE_URL: `http://${PROXY_ALIAS}:${HELPER_PORT}`,
  [auth]: PLACEHOLDER,
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
});

/** Claude の API への中継を起動する。本物の認証情報は、標準入力で渡すのでホストからも見えない。 */
export const startProxy = ({ auth, ...opts }: HelperOptions & { auth: AuthEnv }) =>
  startHelper({ ...opts, what: t("Claude の API への中継用", "Claude API relay"), alias: PROXY_ALIAS, source: PROXY_SOURCE, config: proxyConfig(auth) });
