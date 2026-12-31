/* 作業用コンテナの中で、node の起動のたびに読み込む本体（docs/registries.md）。npm と pnpm の設定を環境変数で足す。
 * 環境変数は、リポジトリの .npmrc より優先される。前に `const REGISTRIES = [{ scope, host, token }]` を足して使う。
 * どの node でも動くので、失敗させず、依存も持たない。対象のイメージの古い node でも読めるよう、`?.`、`??`、`node:` などの新しい書き方を使わない。 */
/* global REGISTRIES */
"use strict";
{
  const { readFileSync } = require("fs");
  const { basename, dirname, join, resolve } = require("path");

  const tool = (/^(npm|npx|pnpm|pnpx|pn|pnx)(-cli)?(\.[cm]?js)?$/.exec(basename(process.argv[1] || "")) || [])[1];
  const npm = tool === "npm" || tool === "npx";

  /** npm と pnpm に、別の場所で動くよう指定した引数の値 */
  const givenDirs = () => {
    const dirs = [];
    const args = tool ? process.argv.slice(2) : [];
    for (let i = 0; i < args.length && args[i] !== "--"; i++) {
      const [, inline] = /^(?:--prefix|--dir)=(.+)$/.exec(args[i]) || [];
      if (inline) dirs.push(inline);
      else if (/^(--prefix|--dir|-C)$/.test(args[i]) && args[i + 1]) dirs.push(args[++i]);
    }
    return dirs;
  };

  /** 今の場所と、引数で指定した場所と、それぞれの上にある .npmrc の行 */
  const npmrcLines = () => {
    const lines = [];
    let cwd;
    try {
      cwd = process.cwd();
    } catch (e) {
      return lines;
    }
    for (const start of [cwd].concat(givenDirs())) {
      for (let dir = resolve(cwd, start); ; dir = dirname(dir)) {
        try {
          lines.push(...readFileSync(join(dir, ".npmrc"), "utf8").split("\n"));
        } catch (e) {} // 無い、または読めない
        if (dirname(dir) === dir) break;
      }
    }
    return lines;
  };
  const lines = npmrcLines();
  /**
   * 上書きする行が参照する変数が無ければ、仮の値を入れる。
   * pnpm 10 は、未定義の変数があると .npmrc 全体を読まず、重ならない設定まで効かなくなる
   */
  const define = (line) => {
    for (const reference of line.match(/\$\{[A-Za-z_]\w*\}/g) || []) {
      const name = reference.slice(2, -1);
      if (process.env[name] === undefined) process.env[name] = "snpa-overridden";
    }
  };
  /** 同じ host の認証の行のキー。npm はパスの長いキーを優先するので、同じキーを上書きする */
  const authKeys = (host) => {
    const keys = [];
    for (const line of lines) {
      const key = (/^\s*(\/\/[^\s=]+):(?:_authToken|_auth|_password|username|tokenHelper)\s*=/.exec(line) || [])[1];
      if (!key || key.slice(2).split("/")[0] !== host) continue;
      keys.push(key);
      define(line);
    }
    return keys;
  };

  const pnpmAuth = {};
  for (const { scope, host, token } of REGISTRIES) {
    const url = `https://${host}/`;
    process.env[`npm_config_${scope}:registry`] = url;
    lines.filter((l) => l.trim().startsWith(`${scope}:registry`)).forEach(define);
    for (const key of [`//${host}/`].concat(authKeys(host))) process.env[`npm_config_${key}:_authToken`] = token;
    const origin = `https://${host}`;
    pnpmAuth[origin] = Object.assign({}, pnpmAuth[origin], { [scope]: { authToken: token } });
    // npm は、環境変数の名前の `_` を `-` に、大文字を小文字に変える。変わるスコープは、このプロセスの引数にも足す
    if (npm && scope !== scope.replace(/_/g, "-").toLowerCase()) process.argv.splice(2, 0, `--${scope}:registry=${url}`);
  }
  // pnpm 11 からは、スコープの対応を npm_config_… から読まない。node で動かない pnpm 12 にも、起動元の corepack から引き継がれる
  process.env.pnpm_config__auth = JSON.stringify(pnpmAuth);
}
