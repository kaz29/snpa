import { readFileSync } from "node:fs";
import { t } from "@snpa/common";
import { HELPER_PORT, startHelper, type HelperOptions } from "./helper-container.js";
import { PROXY_ALIAS } from "./proxy.js";

/* 作業用コンテナから外への出口（docs/egress.md） */

/** run 専用のネットワークの中での名前 */
export const EGRESS_ALIAS = "egress-proxy";
export const EGRESS_SOURCE = readFileSync(new URL("./egress-server.mjs", import.meta.url), "utf8");

const URL_ = `http://${EGRESS_ALIAS}:${HELPER_PORT}`;
/** 中継と、コンテナの中で起動したサーバーには、出口を通さずにつなぐ */
const DIRECT = ["localhost", "127.0.0.1", "::1", PROXY_ALIAS];
/** 作業用コンテナ全体に渡す環境変数。守っているのはネットワークで、これは正しい出口を教えるだけ。services は、出口を通さずにつなぐサービスの名前 */
export function egressEnv(services: string[] = []): Record<string, string> {
  const direct = [...DIRECT, ...services].join(",");
  return {
    HTTP_PROXY: URL_, HTTPS_PROXY: URL_, NO_PROXY: direct,
    http_proxy: URL_, https_proxy: URL_, no_proxy: direct,
  };
}

/** スタックの env で変えられる既定値。Node.js の fetch と corepack は、これが無いと上の変数を見ず、名前解決の失敗になる */
export const EGRESS_DEFAULTS: Record<string, string> = { NODE_USE_ENV_PROXY: "1" };

/** 許可した宛先にだけつなぐコンテナを起動する。断った宛先（名前:ポート）は onDenied に渡す。 */
export const startEgress = ({ allowHosts, onDenied, ...opts }: HelperOptions & { allowHosts: string[]; onDenied: (target: string) => void }) =>
  startHelper({
    ...opts,
    what: t("外への出口の", "egress"),
    alias: EGRESS_ALIAS,
    source: EGRESS_SOURCE,
    config: { allowHosts },
    onLine: (line) => {
      const denied = /^denied (\S+)$/.exec(line);
      if (denied) onDenied(denied[1]!);
      else opts.onLine(line);
    },
  });
