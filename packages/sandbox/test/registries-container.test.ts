import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { parseEventsJsonl } from "@snpa/common";
import { cacheVolume } from "../src/container.js";
import { containerFlow } from "../src/container-flow.js";
import { HELPER_IMAGE } from "../src/helper-container.js";
import { preloadScript } from "../src/registries.js";
import { executeRun } from "../src/run.js";
import { inspectClone } from "../src/workspace.js";
import { startFakeGitHub, type FakeGitHub } from "./fake-github.js";
import { caches, cleanUp, failsWith, ids, IMAGE, noDocker, ok, prepare, prepareAnalysis, sh, tmp } from "./container-helpers.js";
import { assertNoTokenCommit, HOST, registry, TOKEN, TOKEN_ENV } from "./registry-helpers.js";

/** corepack で動かす pnpm。12 は node を使わない実行ファイルで、11 からは npm_config_… を読まない */
const PNPM = ["10.28.0", "11.29.1", "12.31.0"];
/** Node.js、npm、pnpm と、偽のレジストリ（証明書は作るときに生成する） */
const PM_IMAGE = `snpa-test-registry:${process.pid}`;
function buildImage() {
  const dir = tmp();
  copyFileSync(join(import.meta.dirname, "fake-registry.mjs"), join(dir, "fake-registry.mjs"));
  writeFileSync(join(dir, "Dockerfile"), [
    `FROM ${HELPER_IMAGE}`,
    "ENV COREPACK_HOME=/opt/corepack COREPACK_ENABLE_DOWNLOAD_PROMPT=0 COREPACK_ENABLE_AUTO_PIN=0",
    "RUN npm install -g --force corepack@0.37.0 && apk add --no-cache openssl && mkdir -p /opt/fake && cd /opt/fake && openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=fake -keyout key.pem -out cert.pem && chmod 644 key.pem cert.pem",
    // pnpm 12 の本体は、最初に動かしたときに取得される
    ...PNPM.map((v) => `RUN cd /tmp && test "$(corepack pnpm@${v} --version | tail -n 1)" = ${v}`),
    "RUN chmod -R a+rwX /opt/corepack",
    "COPY fake-registry.mjs /opt/fake/",
  ].join("\n"));
  execFileSync("docker", ["build", "-q", "-t", PM_IMAGE, dir], { stdio: "pipe" });
}

const PM_ENV = { CI: "true", npm_config_cache: "/cache/npm", npm_config_store_dir: "/cache/pnpm" };
/** 偽のレジストリを出口にして、コマンドを実行する */
const viaFake = (command: string, { accepts = TOKEN, status = 401 } = {}) =>
  `node /opt/fake/fake-registry.mjs /opt/fake ${createHash("sha256").update(accepts).digest("hex")} /work/got-registry.log --status ${status} -- ${command}`;
const LOCK = { npm: "package-lock.json", pnpm: "pnpm-lock.yaml" } as const;
const PACKAGE_JSON = '{"name":"x","version":"1.0.0"}';
const TOOLS: { tool: string; pm: keyof typeof LOCK; add: string }[] = [
  { tool: "npm", pm: "npm", add: "npm install" },
  ...PNPM.map((v) => ({ tool: `pnpm ${v}`, pm: "pnpm" as const, add: `corepack pnpm@${v} add` })),
];

describe("レジストリの認証（実際の Docker）", { skip: noDocker }, () => {
  before(() => {
    process.env[TOKEN_ENV] = TOKEN;
    buildImage();
  });
  after(() => {
    delete process.env[TOKEN_ENV];
    cleanUp();
    spawnSync("docker", ["rmi", PM_IMAGE], { stdio: "ignore" });
  });

  function sandbox({ npmrc, over = {} }: { npmrc?: string; over?: Record<string, unknown> } = {}) {
    const p = prepare({ image: PM_IMAGE, setup: [], lockfiles: [], depDirs: [], env: PM_ENV, registries: [registry()], ...over }); // 入ったものをホストから見るので、node_modules を volume にしない
    writeFileSync(join(p.workdir, "package.json"), PACKAGE_JSON);
    if (npmrc !== undefined) writeFileSync(join(p.workdir, ".npmrc"), npmrc);
    const read = (path: string) => readFileSync(join(p.workdir, path), "utf8");
    return { ...p, read };
  }

  /** 同じ scope と host について、違う内容を書いた .npmrc。環境変数はコンテナに無い */
  const CONFLICT = [
    "@my-org:registry=https://wrong.example.com/",
    `//${HOST}/:_authToken=\${NODE_AUTH_TOKEN}`,
    // npm は、パスの長いキーを優先する。tarball は /download/ の下にある
    `//${HOST}/download/:_authToken=\${NODE_AUTH_TOKEN}`,
    "",
  ].join("\n");

  function assertInstalled(p: ReturnType<typeof sandbox>, pm: keyof typeof LOCK) {
    assert.equal(JSON.parse(p.read("node_modules/@my-org/hello/package.json")).version, "1.0.0");
    const lock = p.read(LOCK[pm]);
    assert.ok(lock.includes(HOST), lock);
    assert.doesNotMatch(lock, new RegExp(`${TOKEN}|127\\.0\\.0\\.1|localhost|egress-proxy|_authToken`));
    assert.doesNotMatch(p.read("got-registry.log"), /wrong\.example\.com/);
  }

  for (const { tool, pm, add: command } of TOOLS) {
    const add = viaFake(`${command} @my-org/hello@1.0.0`);

    it(`${tool}: setup で取得できる。.npmrc が無くてもよい`, async () => {
      const p = sandbox({ over: { setup: [add] } });
      const s = await p.start();
      try {
        assertInstalled(p, pm);
        assert.equal(existsSync(join(p.workdir, ".npmrc")), false, "リポジトリに .npmrc を作らない");
      } finally {
        await s.remove();
      }
    });

    it(`${tool}: .npmrc の同じ scope と host の行より registries を優先する。環境変数が無くても取得でき、.npmrc は書き換えない`, async () => {
      const p = sandbox({ npmrc: CONFLICT, over: { setup: [add] } });
      const s = await p.start();
      try {
        assertInstalled(p, pm);
        assert.equal(p.read(".npmrc"), CONFLICT);
      } finally {
        await s.remove();
      }
    });

    it(`${tool}: 実装中の依存の追加（Claude と同じ起動の仕方）でも取得できる`, async () => {
      const p = sandbox({ npmrc: CONFLICT });
      const s = await p.start();
      try {
        const r = await s.execFile(["/bin/sh", "-c", add], { input: "" });
        assert.equal(r.code, 0, r.tail);
        assertInstalled(p, pm);
        assert.equal(p.read(".npmrc"), CONFLICT);
      } finally {
        await s.remove();
      }
    });

    it(`${tool}: registries と重ならない .npmrc の設定は、そのまま効く`, async () => {
      const npmrc = `@my-org:registry=https://wrong.example.com/\n//${HOST}/:_authToken=wrong\n@other:registry=https://open.example.com/\nsave-exact=true\n`;
      const p = sandbox({ npmrc });
      const s = await p.start();
      try {
        const r = await s.exec(viaFake(`${command} @my-org/hello @other/open`));
        assert.equal(r.code, 0, r.tail);
        assertInstalled(p, pm);
        // pnpm 11 からは、.npmrc の save-exact を読まない
        const saved = pm === "pnpm" && tool !== `pnpm ${PNPM[0]}` ? "^1.0.0" : "1.0.0";
        assert.deepEqual(JSON.parse(p.read("package.json")).dependencies, { "@my-org/hello": saved, "@other/open": saved });
        assert.equal(p.read(".npmrc"), npmrc);
      } finally {
        await s.remove();
      }
    });
  }

  for (const { tool, add } of TOOLS) for (const status of [401, 403]) {
    it(`${tool}: setup がレジストリの ${status} で失敗したら、認証の失敗の可能性と、host、tokenEnv の名前を示す`, async () => {
      const p = sandbox({ over: { setup: [viaFake(`${add} @my-org/hello@1.0.0`, { accepts: "another", status })] } });
      await assert.rejects(p.start(), (e: Error) => {
        assert.ok(failsWith("SETUP_FAILED")(e), e.message);
        for (const expected of [/認証/, new RegExp(HOST), new RegExp(TOKEN_ENV), new RegExp(`E${status}|${status}`)]) assert.match(e.message, expected);
        assert.ok(!e.message.includes(TOKEN));
        return true;
      });
    });
  }

  it("古い Node.js のイメージでも、設定を読み込んだ node と npm が動く", () => {
    const dir = tmp();
    chmodSync(dir, 0o755);
    writeFileSync(join(dir, "preload.cjs"), preloadScript([{ ...registry(), token: TOKEN }]));
    writeFileSync(join(dir, ".npmrc"), CONFLICT);
    const run = (...command: string[]) => execFileSync("docker", ["run", "--rm", "-v", `${dir}:/work:ro`, "-w", "/work", "-e", "NODE_OPTIONS=--require=/work/preload.cjs", "node:10-alpine", ...command], { encoding: "utf8", stdio: "pipe" });
    assert.equal(run("node", "-p", "process.env['npm_config_@my-org:registry']").trim(), `https://${HOST}/`);
    assert.equal(run("npm", "config", "get", "@my-org:registry").trim(), `https://${HOST}/`);
  });

  it("レジストリと関係のない setup の失敗には、認証の説明を付けない", async () => {
    const p = sandbox({ over: { setup: ["exit 1"] } });
    await assert.rejects(p.start(), (e: Error) => failsWith("SETUP_FAILED")(e) && !e.message.includes(TOKEN_ENV));
  });

  it("トークンは、docker inspect にもラベルにも出ない", async () => {
    const p = sandbox({ over: { setup: ["true"] } });
    const s = await p.start();
    try {
      for (const what of ["ps", "volume", "network"] as const) {
        const found = ids(p.key, what);
        assert.ok(found.length > 0, what);
        const args = what === "ps" ? ["inspect"] : [what, "inspect"];
        assert.ok(!sh("docker", [...args, ...found]).includes(TOKEN), what);
      }
    } finally {
      await s.remove();
    }
  });

  it("registries の host は allowHosts に無くても 443 番に通し、ほかの宛先とポートは断る", async () => {
    const p = sandbox({ over: { allowHosts: [] } });
    const s = await p.start();
    try {
      const connect = async (target: string) => (await s.exec(`printf 'CONNECT ${target} HTTP/1.1\\r\\n\\r\\n' | nc -w 5 egress-proxy 8080 | head -n 1`)).tail;
      const allowed = await connect(`${HOST}:443`);
      assert.match(allowed, /^HTTP\/1\.1 (200|502)/);
      for (const target of [`${HOST}:80`, `sub.${HOST}:443`, "registry.npmjs.org:443"]) assert.match(await connect(target), /^HTTP\/1\.1 403/, target);
    } finally {
      await s.remove();
    }
  });
});

/** Claude の 1 回の起動: 作業（シェル）と、返す結果 */
interface Step { run?: string; out: Record<string, unknown>; error?: boolean }
const analysis: Step = { out: { blockers: [] } };
const work = (run: string, summary = "s"): Step => ({ run, out: { summary, blockers: [] } });
const review = (summary = "レビュー"): Step => ({ out: { summary, findings: [], blockers: [] } });

describe("レジストリのトークンを、コミットと記録に出さない（偽の Claude と実際の Docker）", { skip: noDocker }, () => {
  let github: FakeGitHub;
  let repos = 0;
  const SECOND = "secondvalue9876543210";
  before(async () => {
    process.env[TOKEN_ENV] = TOKEN;
    process.env.SECOND_PAT = SECOND;
    github = await startFakeGitHub();
  });
  after(() => github.close());
  after(() => {
    delete process.env[TOKEN_ENV];
    delete process.env.SECOND_PAT;
    cleanUp();
  });

  function scenario(steps: Step[], stack: Record<string, unknown> = {}) {
    const registries = [registry(), registry({ scope: "@second", host: "npm.example.com", tokenEnv: "SECOND_PAT" })];
    const def = { image: IMAGE, test: "true", setup: [], registries, ...stack };
    const p = prepareAnalysis(ok([]), { stack: def });
    p.req.git.baseSha = sh("git", ["rev-parse", "HEAD"], p.workdir);
    const repo = `reg${++repos}`;
    p.req.github = { owner: "o", repo, apiBase: github.apiBase };
    const origin = join(p.root, "origin.git");
    sh("git", ["init", "-q", "--bare", origin]);
    sh("git", ["remote", "add", "origin", origin], p.workdir);
    sh("git", ["push", "-q", "origin", "HEAD"], p.workdir);
    caches.push(cacheVolume(inspectClone(p.workdir), "s"));
    steps.forEach(({ run = "", out, error = false }, i) => {
      writeFileSync(join(p.workdir, `fake-${i + 1}.out`), JSON.stringify({ is_error: error, structured_output: out }));
      writeFileSync(join(p.workdir, `fake-${i + 1}.sh`), `cd /work\n${run}\ncat /work/fake-${i + 1}.out\n`);
    });
    return {
      ...p, origin,
      pulls: () => github.pulls(repo),
      log: () => sh("git", ["log", "--reverse", "--format=%s", `${p.req.git.baseSha}..HEAD`], p.workdir).split("\n").filter(Boolean),
      /** 記録と PR のどこにも、トークンの値が無い */
      assertSecret: () => {
        const records = p.events() + JSON.stringify(p.status()) + JSON.stringify(github.pulls(repo));
        for (const token of [TOKEN, SECOND]) {
          assert.ok(!records.includes(token), "記録か PR にトークンがあります");
          assertNoTokenCommit(p.workdir, token);
          assertNoTokenCommit(origin, token);
        }
      },
    };
  }

  async function assertRefused(s: ReturnType<typeof scenario>, tokenEnv: string, file?: RegExp) {
    const code = await s.run();
    const error = s.status().error;
    assert.equal(code, 30, JSON.stringify(error));
    assert.equal(error!.retryable, false);
    assert.match(error!.message, new RegExp(tokenEnv));
    if (file) assert.match(error!.message, file);
    assert.equal(sh("git", ["stash", "list"], s.workdir), "");
    assert.equal(sh("git", ["status", "--porcelain"], s.workdir), "");
    assert.deepEqual(parseEventsJsonl(s.events()).errors, []);
    s.assertSecret();
  }

  it("テストのフェーズで、ファイルの中身に値があれば、コミットも push もせずに失敗する", async () => {
    const s = scenario([analysis, work(`echo 'const t = "${TOKEN}";' > app.test.js`)]);
    await assertRefused(s, TOKEN_ENV, /app\.test\.js/);
    assert.deepEqual(s.log(), []);
    assert.equal(sh("git", ["rev-parse", "ai/issue-1"], s.origin), s.req.git.baseSha);
    assert.doesNotMatch(s.status().error!.message, /const t =/, "該当する行は出さない");
  });

  it("実装のフェーズで .npmrc に書かれた値も調べる。前のフェーズのコミットは残る", async () => {
    const s = scenario([analysis, work("touch t1"), work(`echo '//npm.example.com/:_authToken=${SECOND}' > .npmrc`)]);
    await assertRefused(s, "SECOND_PAT", /\.npmrc/);
    assert.deepEqual(s.log(), ["test: t (#1)"]);
    assert.equal(existsSync(join(s.workdir, ".npmrc")), false);
  });

  it("ファイル名に値があれば、伏せ字にして示す", async () => {
    const s = scenario([analysis, work(`touch 'note-${TOKEN}.txt'`)]);
    await assertRefused(s, TOKEN_ENV, /note-.*\.txt/);
    assert.deepEqual(s.log(), []);
  });

  it("コミットメッセージ（要約）に値があれば、コミットせずに失敗する", async () => {
    const s = scenario([analysis, work("touch t1", `トークンは ${TOKEN} です`)]);
    await assertRefused(s, TOKEN_ENV);
    assert.deepEqual(s.log(), []);
  });

  it("Claude が失敗して残った書きかけに値があれば、stash に退避せず捨てる", async () => {
    const s = scenario([analysis, { ...work(`echo ${TOKEN} > leak.txt; echo x > other.txt`), error: true }]);
    assert.notEqual(await s.run(), 0);
    assert.equal(sh("git", ["stash", "list"], s.workdir), "");
    assert.equal(sh("git", ["status", "--porcelain"], s.workdir), "");
    s.assertSecret();
  });

  it("レビューの要約に値があっても、PR と記録には出さない", async () => {
    const s = scenario([analysis, work("touch t1"), work("touch app"), review(`確認した値: ${TOKEN} と ${SECOND}`)]);
    assert.equal(await s.run(), 0, JSON.stringify(s.status().error));
    assert.equal(s.pulls().length, 1);
    s.assertSecret();
  });

  it("コマンドの出力に値があっても、画面への出力、エラーの文、記録には出さない", async () => {
    const s = scenario([], { setup: ["cat got-leak; exit 1"] });
    writeFileSync(join(s.workdir, "got-leak"), `value=${TOKEN}\n`);
    const lines: string[] = [];
    const flow = containerFlow({ stacksDir: join(s.root, "stacks"), onLine: (l) => lines.push(l), prepareImage: async (r) => r.base });
    spawnSync("docker", ["pull", "-q", IMAGE], { stdio: "ignore" });
    assert.equal(await executeRun(s.req, { flow }), 10);
    assert.equal(s.status().error!.code, "SETUP_FAILED");
    assert.match(lines.join("\n"), /value=/);
    assert.ok(!lines.join("\n").includes(TOKEN));
    s.assertSecret();
  });
});
