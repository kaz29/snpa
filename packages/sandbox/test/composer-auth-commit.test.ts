import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { parseEventsJsonl } from "@snpa/common";
import { cacheVolume } from "../src/container.js";
import { containerFlow } from "../src/container-flow.js";
import { executeRun } from "../src/run.js";
import { inspectClone } from "../src/workspace.js";
import { startFakeGitHub, type FakeGitHub } from "./fake-github.js";
import { caches, cleanUp, IMAGE, noDocker, ok, prepareAnalysis, sh } from "./container-helpers.js";
import { assertNoSecret, BASIC_HOST, BEARER, composerAuth, ENV, escaped, GITHUB_PAT, PASSWORD, setValues, unsetValues, USER } from "./composer-helpers.js";
import { assertNoTokenCommit } from "./registry-helpers.js";

/** Claude の 1 回の起動: 作業（シェル）と、返す結果 */
interface Step { run?: string; out: Record<string, unknown>; error?: boolean }
const analysis: Step = { out: { blockers: [] } };
const work = (run: string, summary = "s"): Step => ({ run, out: { summary, blockers: [] } });
const review = (summary: string): Step => ({ out: { summary, findings: [], blockers: [] } });
/** そのままの内容でファイルを書くシェル */
const writeTo = (path: string, text: string) => `cat > ${path} <<'SNPA_EOF'\n${text}\nSNPA_EOF`;

describe("Composer の認証情報を、コミットと記録に出さない（偽の Claude と実際の Docker）", { skip: noDocker }, () => {
  let fakeGitHub: FakeGitHub;
  let repos = 0;
  before(async () => {
    setValues();
    fakeGitHub = await startFakeGitHub();
  });
  after(() => fakeGitHub.close());
  after(() => {
    unsetValues();
    cleanUp();
  });

  function scenario(steps: Step[], stack: Record<string, unknown> = {}) {
    const def = { image: IMAGE, test: "true", setup: [], composerAuth: composerAuth(), ...stack };
    const p = prepareAnalysis(ok([]), { stack: def });
    p.req.git.baseSha = sh("git", ["rev-parse", "HEAD"], p.workdir);
    const repo = `composer${++repos}`;
    p.req.github = { owner: "o", repo, apiBase: fakeGitHub.apiBase };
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
      pulls: () => fakeGitHub.pulls(repo),
      log: () => sh("git", ["log", "--reverse", "--format=%s", `${p.req.git.baseSha}..HEAD`], p.workdir).split("\n").filter(Boolean),
      /** 記録、PR、コミットのどこにも、値が無い */
      assertSecret: () => {
        assertNoSecret(p.events() + JSON.stringify(p.status()) + JSON.stringify(fakeGitHub.pulls(repo)), "記録か PR");
        for (const secret of [GITHUB_PAT, PASSWORD, escaped(PASSWORD), BEARER]) {
          assertNoTokenCommit(p.workdir, secret);
          assertNoTokenCommit(origin, secret);
        }
      },
    };
  }

  async function assertRefused(s: ReturnType<typeof scenario>, env: string, file?: RegExp) {
    const code = await s.run();
    const error = s.status().error;
    assert.equal(code, 30, JSON.stringify(error));
    assert.equal(error!.retryable, false);
    assert.ok(error!.message.includes(env), error!.message);
    if (file) assert.match(error!.message, file);
    assert.equal(sh("git", ["stash", "list"], s.workdir), "");
    assert.equal(sh("git", ["status", "--porcelain"], s.workdir), "");
    assert.deepEqual(parseEventsJsonl(s.events()).errors, []);
    s.assertSecret();
  }

  it("composer config が書くような auth.json があれば、コミットも push もせずに失敗する", async () => {
    const authJson = JSON.stringify({ "http-basic": { [BASIC_HOST]: { username: USER, password: PASSWORD } } }, null, 4);
    const s = scenario([analysis, work(writeTo("auth.json", authJson))]);
    await assertRefused(s, ENV.password, /auth\.json/);
    assert.deepEqual(s.log(), []);
    assert.equal(sh("git", ["rev-parse", "ai/issue-1"], s.origin), s.req.git.baseSha);
  });

  it("実装のフェーズで書かれた token も調べる。前のフェーズのコミットは残る", async () => {
    const s = scenario([analysis, work("touch t1"), work(writeTo("config.php", `$token = "${GITHUB_PAT}";`))]);
    await assertRefused(s, ENV.github, /config\.php/);
    assert.deepEqual(s.log(), ["test: t (#1)"]);
  });

  it("コミットメッセージ（要約）にエスケープした password があれば、コミットせずに失敗する", async () => {
    const s = scenario([analysis, work("touch t1", `パスワードは ${escaped(PASSWORD)} です`)]);
    await assertRefused(s, ENV.password);
    assert.deepEqual(s.log(), []);
  });

  it("Claude が失敗して残った書きかけに値があれば、stash に退避せず捨てる", async () => {
    const s = scenario([analysis, { ...work(`${writeTo("leak.txt", escaped(PASSWORD))}\necho x > other.txt`), error: true }]);
    assert.notEqual(await s.run(), 0);
    assert.equal(sh("git", ["stash", "list"], s.workdir), "");
    assert.equal(sh("git", ["status", "--porcelain"], s.workdir), "");
    s.assertSecret();
  });

  it("レビューの要約に値があっても、PR と記録には出さない。ユーザー名はコミットできる", async () => {
    const s = scenario([analysis, work(`echo ${USER} > t1`), work("touch app"), review(`確認した値: ${GITHUB_PAT} ${PASSWORD} ${escaped(PASSWORD)} ${BEARER}`)]);
    assert.equal(await s.run(), 0, JSON.stringify(s.status().error));
    assert.equal(s.pulls().length, 1);
    s.assertSecret();
  });

  it("コマンドの出力に値があっても、画面への出力、エラーの文、記録には出さない", async () => {
    const s = scenario([], { setup: ["cat got-leak; exit 1"] });
    writeFileSync(join(s.workdir, "got-leak"), [GITHUB_PAT, PASSWORD, escaped(PASSWORD), BEARER].map((v) => `value=${v}\n`).join(""));
    const lines: string[] = [];
    const flow = containerFlow({ stacksDir: join(s.root, "stacks"), onLine: (l) => lines.push(l), prepareImage: async (r) => r.base });
    spawnSync("docker", ["pull", "-q", IMAGE], { stdio: "ignore" });
    assert.equal(await executeRun(s.req, { flow }), 10);
    assert.equal(s.status().error!.code, "SETUP_FAILED");
    assert.match(lines.join("\n"), /value=/);
    assertNoSecret(lines.join("\n"), "画面への出力");
    s.assertSecret();
  });
});
