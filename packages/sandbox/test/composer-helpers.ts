import assert from "node:assert/strict";

/** 名前からは秘密情報と分からない環境変数。スタックの composerAuth を見て伏せることを確かめる */
export const ENV = { github: "MY_COMPOSER_GH_PAT", user: "MY_COMPOSER_USER", password: "MY_COMPOSER_PW", bearer: "MY_COMPOSER_PAT" };
export const BASIC_HOST = "repo.example.com";
export const BEARER_HOST = "packages.example.com";

export const GITHUB_PAT = "github_pat_composerTest0123456789abcdef";
/** ありふれた値でもよいので、秘密情報として扱わない */
export const USER = "composer-reader";
/** JSON の文字列にするとエスケープされる記号を含む */
export const PASSWORD = 'pw7Marker"q\\z/Xy9';
export const BEARER = "bearvalue0123456789XYZ";
export const escaped = (value: string) => JSON.stringify(value).slice(1, -1);
/** 秘密情報と、その一部。エスケープを重ねても（docker inspect など）、記号の無い部分は変わらない */
export const SECRETS = [GITHUB_PAT, PASSWORD, escaped(PASSWORD), "pw7Marker", BEARER];
export const assertNoSecret = (text: string, what = "") => SECRETS.forEach((s) => assert.ok(!text.includes(s), `${what} に秘密情報があります: ${s}`));

export const VALUES: Record<string, string> = { [ENV.github]: GITHUB_PAT, [ENV.user]: USER, [ENV.password]: PASSWORD, [ENV.bearer]: BEARER };
export const setValues = () => void Object.assign(process.env, VALUES);
export const unsetValues = () => Object.keys(VALUES).forEach((name) => delete process.env[name]);

export const github = (over: Record<string, unknown> = {}) => ({ type: "github", tokenEnv: ENV.github, ...over });
export const basic = (over: Record<string, unknown> = {}) => ({ type: "http-basic", host: BASIC_HOST, usernameEnv: ENV.user, passwordEnv: ENV.password, ...over });
export const bearer = (over: Record<string, unknown> = {}) => ({ type: "bearer", host: BEARER_HOST, tokenEnv: ENV.bearer, ...over });
export const composerAuth = () => [github(), basic(), bearer()];
