import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { parseEventsJsonl } from "@snpa/common";
import { cacheVolume } from "../src/container.js";
import { containerFlow } from "../src/container-flow.js";
import { executeRun } from "../src/run.js";
import { inspectClone } from "../src/workspace.js";
import { startFakeGitHub, type FakeGitHub } from "./fake-github.js";
import { caches, cleanUp, IMAGE, noDocker, ok, prepareAnalysis, sh } from "./container-helpers.js";
import { assertNoTokenCommit, registry, TOKEN, TOKEN_ENV } from "./registry-helpers.js";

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
