import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { HELPER_IMAGE } from "../src/helper-container.js";
import { cleanUp, failsWith, ids, noDocker, prepare, sh, tmp } from "./container-helpers.js";
import {
  assertNoSecret, BASIC_HOST, BEARER, basic, BEARER_HOST, bearer, composerAuth, ENV, github, GITHUB_PAT, PASSWORD, setValues, unsetValues, USER,
} from "./composer-helpers.js";

/** Composer と、偽のサーバーを動かす Node.js（証明書は作るときに生成する） */
const COMPOSER_IMAGE = `snpa-test-composer:${process.pid}`;
function buildImage() {
  const dir = tmp();
  copyFileSync(join(import.meta.dirname, "fake-composer.mjs"), join(dir, "fake-composer.mjs"));
  const names = ["api.github.com", "codeload.github.com", BASIC_HOST, "second.example.com", BEARER_HOST, "open.example.com"];
  writeFileSync(join(dir, "Dockerfile"), [
    "FROM composer:2",
    `COPY --from=${HELPER_IMAGE} /usr/local/bin/node /usr/local/bin/node`,
    "RUN apk add --no-cache libstdc++ openssl",
    // 証明書の期限は 2 日。キャッシュに残った古いものを使わないように、日付が変わったら作り直す
    "ARG CERT_DATE",
    `RUN mkdir -p /opt/fake && cd /opt/fake && openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=fake -addext "subjectAltName=${names.map((n) => `DNS:${n}`).join(",")}" -keyout key.pem -out cert.pem && chmod 644 key.pem cert.pem`,
    "ENV SSL_CERT_FILE=/opt/fake/cert.pem",
    "COPY fake-composer.mjs /opt/fake/",
  ].join("\n"));
  const today = new Date().toISOString().slice(0, 10);
  execFileSync("docker", ["build", "-q", "--build-arg", `CERT_DATE=${today}`, "-t", COMPOSER_IMAGE, dir], { stdio: "pipe" });
}

// キャッシュに残ったもので、認証なしに取得できたように見えないようにする
const COMPOSER_ENV = { COMPOSER_CACHE_DIR: "/tmp/composer-cache", COMPOSER_NO_INTERACTION: "1", COMPOSER_NO_AUDIT: "1" };
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const ACCEPTS = {
  "github.com": sha256(GITHUB_PAT),
  [BASIC_HOST]: sha256(`${USER}:${PASSWORD}`),
  "second.example.com": sha256("second-user:second-password"),
  [BEARER_HOST]: sha256(BEARER),
};
/** 偽のサーバーを出口にして、コマンドを実行する */
const viaFake = (command: string, config: { accepts?: Record<string, string>; status?: number } = {}) =>
  `node /opt/fake/fake-composer.mjs /opt/fake ${Buffer.from(JSON.stringify({ accepts: ACCEPTS, ...config })).toString("base64")} /work/got-composer.log -- ${command}`;
/** どの認証情報も受け付けない */
const refusing = (command: string, status: number) => viaFake(command, { accepts: {}, status });

const repository = (host: string) => ({ type: "composer", url: `https://${host}` });
const vcs = (url: string) => ({ type: "vcs", url });
const HTTPS_URL = "https://github.com/acme/private";
const SSH_URL = "git@github.com:acme/private.git";
const KINDS = [
  { type: "github", entry: github, name: "acme/private", repo: vcs(HTTPS_URL), host: "github.com", envs: [ENV.github] },
  { type: "http-basic", entry: basic, name: "acme/basic", repo: repository(BASIC_HOST), host: BASIC_HOST, envs: [ENV.user, ENV.password] },
  { type: "bearer", entry: bearer, name: "acme/bearer", repo: repository(BEARER_HOST), host: BEARER_HOST, envs: [ENV.bearer] },
];
const composerJson = (repositories: object[], packages: string[]) =>
  JSON.stringify({ repositories: [...repositories, { "packagist.org": false }], ...(packages.length ? { require: Object.fromEntries(packages.map((p) => [p, "1.0.0"])) } : {}) });

describe("Composer の認証（実際の Docker）", { skip: noDocker }, () => {
  before(() => {
    setValues();
    buildImage();
  });
  after(() => {
    unsetValues();
    cleanUp();
    spawnSync("docker", ["rmi", COMPOSER_IMAGE], { stdio: "ignore" });
  });

  function sandbox({ repos, packages = [], over = {}, authJson }: { repos: object[]; packages?: string[]; over?: Record<string, unknown>; authJson?: string }) {
    const p = prepare({ image: COMPOSER_IMAGE, setup: [], lockfiles: [], depDirs: [], env: COMPOSER_ENV, composerAuth: composerAuth(), ...over }); // 入ったものをホストから見るので、vendor を volume にしない
    writeFileSync(join(p.workdir, "composer.json"), composerJson(repos, packages));
    if (authJson !== undefined) writeFileSync(join(p.workdir, "auth.json"), authJson);
    const read = (path: string) => readFileSync(join(p.workdir, path), "utf8");
    return { ...p, read };
  }

  function assertInstalled(p: ReturnType<typeof sandbox>, names: string[]) {
    for (const name of names) assert.ok(existsSync(join(p.workdir, "vendor", name, "composer.json")), name);
    const lock = p.read("composer.lock");
    assertNoSecret(lock, "composer.lock");
    for (const word of ["COMPOSER_AUTH", "github-oauth", USER, "127.0.0.1", "egress-proxy"]) assert.ok(!lock.includes(word), word);
    assert.doesNotMatch(p.read("got-composer.log"), /CONNECT (www\.)?github\.com:/, "github.com にはつながない");
  }

  for (const { type, entry, name, repo } of KINDS) {
    it(`${type}: setup で取得できる`, async () => {
      const p = sandbox({ repos: [repo], packages: [name], over: { composerAuth: [entry()], setup: [viaFake("composer install")] } });
      const s = await p.start();
      try {
        assertInstalled(p, [name]);
        assert.equal(existsSync(join(p.workdir, "auth.json")), false, "リポジトリに auth.json を作らない");
      } finally {
        await s.remove();
      }
    });

    it(`${type}: 実装中の composer require（Claude と同じ起動の仕方）で取得できる。コンテナの再起動の後も同じ`, async () => {
      const p = sandbox({ repos: [repo], over: { composerAuth: [entry()] } });
      const s = await p.start();
      try {
        const require = viaFake(`composer require ${name}:1.0.0`);
        const r = await s.execFile(["/bin/sh", "-c", require], { input: "" });
        assert.equal(r.code, 0, r.tail);
        assertInstalled(p, [name]);
        await s.restart();
        const again = await s.exec(`rm -rf vendor composer.lock && ${viaFake("composer update")}`);
        assert.equal(again.code, 0, again.tail);
        assertInstalled(p, [name]);
      } finally {
        await s.remove();
      }
    });
  }

  for (const url of [HTTPS_URL, SSH_URL]) {
    it(`GitHub は ${url} の書き方でも、zip で取得でき、github.com につながない`, async () => {
      const p = sandbox({ repos: [vcs(url)], packages: ["acme/private"], over: { composerAuth: [github()], setup: [viaFake("composer install")] } });
      const s = await p.start();
      try {
        assertInstalled(p, ["acme/private"]);
        const [locked] = JSON.parse(p.read("composer.lock")).packages;
        assert.match(locked.dist.url, /^https:\/\/api\.github\.com\/repos\/acme\/private\/zipball\//);
        assert.match(p.read("got-composer.log"), /GET codeload\.github\.com\//);
      } finally {
        await s.remove();
      }
    });
  }

  it("auth.json に同じ種類で同じホストの認証があっても composerAuth で取得でき、重ならない設定は効き、auth.json は変わらない", async () => {
    const authJson = JSON.stringify({
      "github-oauth": { "github.com": "github_pat_wrongwrongwrongwrong" },
      "http-basic": { [BASIC_HOST]: { username: "wrong", password: "wrong-password" }, "second.example.com": { username: "second-user", password: "second-password" } },
      bearer: { [BEARER_HOST]: "wrong-token" },
    }, null, 4);
    const names = [...KINDS.map((k) => k.name), "acme/second"];
    const repos = [...KINDS.map((k) => k.repo), repository("second.example.com")];
    const p = sandbox({ repos, packages: names, authJson, over: { setup: [viaFake("composer install")] } });
    const s = await p.start();
    try {
      assertInstalled(p, names);
      assert.equal(p.read("auth.json"), authJson);
    } finally {
      await s.remove();
    }
  });

  for (const { type, entry, name, repo, host, envs } of KINDS) for (const status of [401, 403, 404]) {
    it(`${type}: setup が ${status} で失敗したら、認証か権限の可能性と、host、環境変数の名前を示す`, async () => {
      const p = sandbox({ repos: [repo], packages: [name], over: { composerAuth: [entry()], setup: [refusing("composer install", status)] } });
      await assert.rejects(p.start(), (e: Error) => {
        assert.ok(failsWith("SETUP_FAILED")(e), e.message);
        for (const expected of ["認証", "権限", host, ...envs]) assert.ok(e.message.includes(expected), `${expected}: ${e.message}`);
        assertNoSecret(e.message, "エラーの文");
        return true;
      });
    });
  }

  it("宛先と関係の無い setup の失敗には、説明を付けない", async () => {
    // 認証は通るが、その版は無い
    const p = sandbox({ repos: [repository(BEARER_HOST)], over: { setup: [viaFake("composer require acme/bearer:9.9.9")] } });
    await assert.rejects(p.start(), (e: Error) => failsWith("SETUP_FAILED")(e) && !e.message.includes(ENV.bearer));
  });

  it("値は、docker inspect にもラベルにも出ない", async () => {
    const p = sandbox({ repos: [], over: { setup: ["true"] } });
    const s = await p.start();
    try {
      for (const what of ["ps", "volume", "network"] as const) {
        const found = ids(p.key, what);
        assert.ok(found.length > 0, what);
        const args = what === "ps" ? ["inspect"] : [what, "inspect"];
        assertNoSecret(sh("docker", [...args, ...found]), `docker inspect（${what}）`);
      }
    } finally {
      await s.remove();
    }
  });

  it("composerAuth の無いスタックには、ホストの COMPOSER_AUTH を渡さない", async (t) => {
    process.env.COMPOSER_AUTH = JSON.stringify({ bearer: { [BEARER_HOST]: BEARER } });
    t.after(() => void delete process.env.COMPOSER_AUTH);
    const p = sandbox({ repos: [repository(BEARER_HOST)], packages: ["acme/bearer"], over: { composerAuth: [] } });
    const s = await p.start();
    try {
      assert.equal((await s.exec('test -z "${COMPOSER_AUTH+x}"')).code, 0);
      const r = await s.exec(viaFake("composer install"));
      assert.notEqual(r.code, 0, r.tail);
      assert.match(p.read("got-composer.log"), /packages\.json 401/);
    } finally {
      await s.remove();
    }
  });

  /** 作業用コンテナから、出口に CONNECT を送ったときの 1 行目 */
  async function connects(over: Record<string, unknown>, allowed: string[], denied: string[]) {
    const p = sandbox({ repos: [], over: { allowHosts: [], ...over } });
    const s = await p.start();
    try {
      const connect = async (target: string) => (await s.exec(`printf 'CONNECT ${target} HTTP/1.1\\r\\n\\r\\n' | nc -w 5 egress-proxy 8080 | head -n 1`)).tail;
      for (const target of allowed) assert.match(await connect(target), /^HTTP\/1\.1 (200|502)/, target);
      for (const target of denied) assert.match(await connect(target), /^HTTP\/1\.1 403/, target);
    } finally {
      await s.remove();
    }
  }

  it("composerAuth の宛先は allowHosts に無くても 443 番に通し、github.com とほかの宛先、ポートは断る", async () => {
    await connects(
      {},
      ["api.github.com:443", "codeload.github.com:443", `${BASIC_HOST}:443`, `${BEARER_HOST}:443`],
      ["github.com:443", "api.github.com:80", `${BASIC_HOST}:80`, `sub.${BEARER_HOST}:443`, "repo.packagist.org:443"],
    );
  });

  it("type: github が無ければ、GitHub の宛先は許可しない", async () => {
    await connects({ composerAuth: [bearer()] }, [`${BEARER_HOST}:443`], ["api.github.com:443", "codeload.github.com:443", "github.com:443"]);
  });
});
