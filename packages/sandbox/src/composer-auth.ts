import { t } from "@snpa/common";
import { hostCredentialProblem } from "./auth.js";
import { RunFailure } from "./flow.js";
import { hideSecrets } from "./redact.js";
import type { Stack } from "./stack.js";
import type { Secret } from "./work-tree.js";

/* 認証が要る GitHub リポジトリと Composer リポジトリ（docs/decisions/D105-composer-auth.md） */

export type ComposerAuth = Stack["composerAuth"][number];

/** 作業用コンテナの中で、COMPOSER_AUTH の値を置く場所。tmpfs なので、再起動のたびに書き直す */
export const COMPOSER_AUTH_DIR = "/run/snpa-composer";
export const COMPOSER_AUTH_FILE = `${COMPOSER_AUTH_DIR}/auth.json`;

/**
 * argv を、COMPOSER_AUTH を足して起動するコマンドにする。
 * `docker run -e` や `docker exec -e` だと docker inspect やホストのプロセス一覧に出るので、コンテナの中でファイルから読む
 */
export const withComposerAuth = (shell: string, argv: string[]) =>
  [shell, "-c", `COMPOSER_AUTH=$(/bin/cat ${COMPOSER_AUTH_FILE}) || exit 125; export COMPOSER_AUTH; exec "$@"`, "snpa", ...argv];

/** これより短い値は、関係のない文字列まで伏せ字や検査の対象にしてしまう */
const MIN_SECRET_LENGTH = 8;

/** 通信を許可する宛先。github.com は、push でコードを持ち出せるので許可しない */
export const composerHosts = (list: ComposerAuth[]) =>
  list.flatMap((a) => (a.type === "github" ? ["api.github.com", "codeload.github.com"] : [a.host]));

/** 使う環境変数の名前 */
export const composerEnvNames = (a: ComposerAuth) => (a.type === "http-basic" ? [a.usernameEnv, a.passwordEnv] : [a.tokenEnv]);

/** 秘密の値を持つ環境変数の名前 */
const secretEnv = (a: ComposerAuth) => (a.type === "http-basic" ? a.passwordEnv : a.tokenEnv);

/** 使えない理由。値は含めない */
export function composerProblems(env: NodeJS.ProcessEnv, a: ComposerAuth): string[] {
  return composerEnvNames(a).flatMap((name) => {
    const value = env[name];
    if (!value) return [t(`環境変数 ${name} がありません（未設定か空）。Composer の認証情報を設定してください`, `Environment variable ${name} is missing (unset or empty). Set the Composer credential`)];
    const forbidden = hostCredentialProblem(env, t(`環境変数 ${name}`, `environment variable ${name}`), value);
    if (forbidden) return [forbidden];
    // ユーザー名は、ありふれた短い値でもよい。passwordEnv と同じ変数なら、password として調べる
    if (name !== secretEnv(a)) return [];
    // password は、空白や非 ASCII の文字を含みうる
    if (a.type !== "http-basic" && !/^[\x21-\x7e]+$/.test(value)) {
      return [t(
        `環境変数 ${name} に空白・改行・全角文字が混ざっています。トークンだけを設定してください（.env の改行が CRLF だと、末尾に混ざることがあります）`,
        `Environment variable ${name} contains spaces, line breaks, or full-width characters. Set only the token (a .env file with CRLF line endings can leave one at the end)`,
      )];
    }
    if (value.length < MIN_SECRET_LENGTH) return [t(`環境変数 ${name} の値が短すぎます（${MIN_SECRET_LENGTH} 文字以上が必要）`, `The value of environment variable ${name} is too short (at least ${MIN_SECRET_LENGTH} characters are required)`)];
    if (a.type === "github" && !value.startsWith("github_pat_")) {
      return [t(
        `環境変数 ${name} の値が github_pat_ で始まりません。fine-grained PAT（Contents の Read-only だけ）を設定してください。classic PAT は使えません`,
        `The value of environment variable ${name} does not start with github_pat_. Set a fine-grained PAT (Contents Read-only only). A classic PAT cannot be used`,
      )];
    }
    return [];
  });
}

/** 値そのものと、JSON の文字列としてエスケープした形。道具によって、`/` は `\/` に、非 ASCII の文字は `\uXXXX` になる（PHP の json_encode の既定は両方） */
function forms(value: string): string[] {
  const escaped = JSON.stringify(value).slice(1, -1);
  const ascii = escaped.replace(/[\u0080-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  return [...new Set([value, ...[escaped, ascii].flatMap((s) => [s, s.replaceAll("/", "\\/")])])];
}

/**
 * composerAuth の値を読み、COMPOSER_AUTH の中身と、コミットに入れてはいけない値を返す。秘密の値は、以後の出力では伏せる。
 * 1 つでも使えなければ、再試行しない失敗にする
 */
export function composerCredentials({ composerAuth }: Pick<Stack, "composerAuth">, env: NodeJS.ProcessEnv = process.env): { json: string | null; secrets: Secret[] } {
  const problems = [...new Set(composerAuth.flatMap((a) => composerProblems(env, a)))];
  if (problems.length) throw new RunFailure("COMPOSER_AUTH_MISSING", problems.join("\n"), false);
  if (composerAuth.length === 0) return { json: null, secrets: [] };

  const auth: Record<string, Record<string, unknown>> = {};
  const secrets: Secret[] = [];
  for (const a of composerAuth) {
    const tokenEnv = secretEnv(a);
    const token = env[tokenEnv]!;
    // CRLF の .env などで末尾に改行が混ざると、除いた値がファイルや出力に現れうる
    const trimmed = token.trimEnd();
    const values = trimmed.length >= MIN_SECRET_LENGTH ? [token, trimmed] : [token];
    secrets.push(...[...new Set(values.flatMap(forms))].map((form) => ({ tokenEnv, token: form })));
    if (a.type === "github") (auth["github-oauth"] ??= {})["github.com"] = token;
    else if (a.type === "bearer") (auth.bearer ??= {})[a.host] = token;
    else (auth["http-basic"] ??= {})[a.host] = { username: env[a.usernameEnv]!, password: token };
  }
  hideSecrets(secrets.map((s) => s.token));
  return { json: JSON.stringify(auth), secrets };
}

/**
 * 失敗したコマンドの出力が、composerAuth の宛先の 401、403、404 に見えれば、その説明を返す。
 * Composer は長いエラーを端末の幅で折り返すので、空白と改行を除いてから調べる
 */
export function composerAuthHint(output: string, list: ComposerAuth[]): string | null {
  const text = output.replace(/\s+/g, "");
  const refused = (host: string) => {
    const url = `["']https://${host.replaceAll(".", "\\.")}(?::443)?/[^"']*["']`;
    // `"<url>" file could not be downloaded (HTTP/2 404 )` と `Invalid credentials (HTTP 401) for '<url>'`
    return new RegExp(`${url}[A-Za-z]{0,60}\\(HTTP(?:/[\\d.]+)?40[134]|\\(HTTP40[134]\\)for${url}`, "i").test(text);
  };
  // 読めない非公開リポジトリには 404 が返り、Composer は SSH での clone を試して失敗する
  const github = /Failedtoclonethegit@github\.com:|Couldnotauthenticateagainstgithub\.com/i;
  const hints = list
    .filter((a) => (a.type === "github" ? github.test(text) || composerHosts([a]).some(refused) : refused(a.host)))
    .map((a) => {
      const host = a.type === "github" ? "github.com" : a.host;
      return t(
        `Composer の認証に失敗したか、権限が足りない可能性があります（host: ${host}、環境変数: ${composerEnvNames(a).join("、")}）。値が有効か、読み取りの権限があるかを確かめてください`,
        `Composer authentication may have failed, or permission may be missing (host: ${host}, environment variables: ${composerEnvNames(a).join(", ")}). Check that the values are valid and have read permission`,
      );
    });
  return hints.length ? hints.join("\n") : null;
}
