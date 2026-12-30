/* 作業用コンテナの中で、node の起動のたびに読み込む本体（docs/registries.md）。npm と pnpm の設定を環境変数で足す。
 * 環境変数は、リポジトリの .npmrc より優先される。前に `const REGISTRIES = [{ scope, host, token }]` を足して使う。
 * どの node でも動くので、失敗させず、依存も持たない。 */
/* global REGISTRIES */
"use strict";
{
  const { readFileSync } = require("node:fs");
  const { basename, dirname, join } = require("node:path");

  /** 今の場所と、その上の .npmrc の行 */
  const npmrcLines = () => {
    const lines = [];
    let dir;
    try {
      dir = process.cwd();
    } catch {
      return lines;
    }
    for (; ; dir = dirname(dir)) {
      try {
        lines.push(...readFileSync(join(dir, ".npmrc"), "utf8").split("\n"));
      } catch {}
      if (dirname(dir) === dir) return lines;
    }
  };
  const lines = npmrcLines();
  /**
   * 上書きする行が参照する変数が無ければ、仮の値を入れる。
   * pnpm は、未定義の変数があると .npmrc 全体を読まず、重ならない設定まで効かなくなる
   */
  const define = (line) => {
    for (const [, name] of line.matchAll(/\$\{([A-Za-z_]\w*)\}/g)) process.env[name] ??= "snpa-overridden";
  };
  /** 同じ host の認証の行のキー。npm はパスの長いキーを優先するので、同じキーを上書きする */
  const authKeys = (host) => {
    const keys = [];
    for (const line of lines) {
      const key = /^\s*(\/\/[^\s=]+):(?:_authToken|_auth|_password|username|tokenHelper)\s*=/.exec(line)?.[1];
      if (!key || key.slice(2).split("/")[0] !== host) continue;
      keys.push(key);
      define(line);
    }
    return keys;
  };

  const npm = /^(npm|npx)(-cli\.js)?$/.test(basename(process.argv[1] ?? ""));
  for (const { scope, host, token } of REGISTRIES) {
    const url = `https://${host}/`;
    process.env[`npm_config_${scope}:registry`] = url;
    lines.filter((l) => l.trimStart().startsWith(`${scope}:registry`)).forEach(define);
    for (const key of [`//${host}/`, ...authKeys(host)]) process.env[`npm_config_${key}:_authToken`] = token;
    // npm は、環境変数の名前の `_` を `-` に、大文字を小文字に変える。変わるスコープは、このプロセスの引数にも足す
    if (npm && scope !== scope.replace(/_/g, "-").toLowerCase()) process.argv.splice(2, 0, `--${scope}:registry=${url}`);
  }
}
