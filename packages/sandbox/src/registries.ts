import { readFileSync } from "node:fs";
import { t } from "@snpa/common";
import { hostCredentialProblem } from "./auth.js";
import { composerHosts } from "./composer-auth.js";
import { RunFailure } from "./flow.js";
import { hideSecrets } from "./redact.js";
import type { Stack } from "./stack.js";

/* 認証が要る npm レジストリ（docs/registries.md） */

export type Registry = Stack["registries"][number];
export type RegistryToken = Registry & { token: string };

/** 作業用コンテナの中で、設定を置く場所。tmpfs なので、再起動のたびに書き直す */
export const REGISTRY_DIR = "/run/snpa-registry";
export const REGISTRY_PRELOAD = `${REGISTRY_DIR}/preload.cjs`;
const PRELOAD_SOURCE = readFileSync(new URL("./registry-preload.cjs", import.meta.url), "utf8");

/** トークンを含む、preload の中身。引数や環境変数に書くと ps や docker inspect から見えるので、標準入力で書き込む */
export const preloadScript = (tokens: RegistryToken[]) =>
  `const REGISTRIES = ${JSON.stringify(tokens.map(({ scope, host, token }) => ({ scope, host, token })))};\n${PRELOAD_SOURCE}`;

/** 通信を許可する宛先。registries と composerAuth の宛先は、allowHosts に書かなくてよい */
export const allowedHosts = ({ allowHosts, registries, composerAuth }: Pick<Stack, "allowHosts" | "registries" | "composerAuth">) =>
  [...new Set([...allowHosts, ...registries.map((r) => r.host), ...composerHosts(composerAuth)])];

/** これより短い値は、`prod_impl` のような関係のない文字列まで伏せ字や検査の対象にしてしまう。本物のトークンはもっと長い */
const MIN_TOKEN_LENGTH = 16;

/** 使えない理由。使えれば null。値は含めない */
export function tokenProblem(env: NodeJS.ProcessEnv, name: string): string | null {
  const value = env[name];
  if (!value) return t(`環境変数 ${name} がありません（未設定か空）。レジストリのトークンを設定してください`, `Environment variable ${name} is missing (unset or empty). Set the registry token`);
  if (!/^[\x21-\x7e]+$/.test(value)) return t(`環境変数 ${name} に空白・改行・全角文字が混ざっています`, `Environment variable ${name} contains spaces, line breaks, or full-width characters`);
  if (value.length < MIN_TOKEN_LENGTH) {
    return t(
      `環境変数 ${name} の値が短すぎます（${MIN_TOKEN_LENGTH} 文字以上が必要）。仮の値ではなく、レジストリのトークンを設定してください`,
      `The value of environment variable ${name} is too short (at least ${MIN_TOKEN_LENGTH} characters are required). Set the registry token, not a placeholder`,
    );
  }
  return hostCredentialProblem(env, t(`環境変数 ${name}`, `environment variable ${name}`), value);
}

/** registries のトークンを読む。以後の出力では伏せる。1 つでも使えなければ、再試行しない失敗にする */
export function registryTokens({ registries }: Pick<Stack, "registries">, env: NodeJS.ProcessEnv = process.env): RegistryToken[] {
  const problems = [...new Set(registries.map((r) => tokenProblem(env, r.tokenEnv)).filter((p) => p !== null))];
  if (problems.length) throw new RunFailure("REGISTRY_TOKEN_MISSING", problems.join("\n"), false);
  const tokens = registries.map((r) => ({ ...r, token: env[r.tokenEnv]! }));
  hideSecrets(tokens.map((t) => t.token));
  return tokens;
}

/** 失敗したコマンドの出力が、レジストリの 401 か 403 に見えれば、その説明を返す */
export function registryAuthHint(output: string, registries: Registry[]): string | null {
  const lines = output.split("\n");
  const refused = (l: string) => /\bE?40[13]\b|FETCH_40[13]/.test(l);
  // npm は、URL を出さずに E401 だけを報告することがある
  const unknown = lines.some((l) => /\bcode E401\b/.test(l)) && !/https?:\/\//.test(output);
  const hosts = new Map(registries.map((r) => [r.host, r.tokenEnv]));
  const found = [...hosts].filter(([host]) => {
    const url = new RegExp(`//${host.replaceAll(".", "\\.")}(:443)?/`, "i");
    return unknown || lines.some((l) => url.test(l) && refused(l));
  });
  if (found.length === 0) return null;
  return found
    .map(([host, tokenEnv]) => t(
      `レジストリの認証に失敗した可能性があります（host: ${host}、tokenEnv: ${tokenEnv}）。トークンが有効か、読み取りの権限があるかを確かめてください`,
      `Registry authentication may have failed (host: ${host}, tokenEnv: ${tokenEnv}). Check that the token is valid and has read permission`,
    ))
    .join("\n");
}
