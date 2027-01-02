import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { describe, it } from "node:test";
import { GitOps } from "../src/orchestrator/git.js";

/* clone の途中で snpa start が強制終了されたときの作業ツリー（docs/specs/issue-254.md） */

const sh = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, encoding: "utf8" }).trim();
const B = "ai/issue-1";
const ident = { userName: "o", userEmail: "o@o" };
const MODULE = new URL("../src/orchestrator/git.ts", import.meta.url).href;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (cond: () => boolean, what: string) => {
  const deadline = Date.now() + 20_000;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timeout: ${what}`);
    await sleep(20);
  }
};

/** main と、内容の違う作業ブランチがあるリモート */
function setup() {
  const root = mkdtempSync(join(tmpdir(), "clone-"));
  const remote = join(root, "remote.git");
  const seed = join(root, "seed");
  sh(root, "init", "-q", "--bare", "-b", "main", remote);
  sh(root, "clone", "-q", remote, seed);
  writeFileSync(join(seed, "file.txt"), "main\n");
  sh(seed, "add", ".");
  sh(seed, "commit", "-q", "-m", "init");
  sh(seed, "push", "-q", "origin", "HEAD:main");
  sh(seed, "checkout", "-q", "-b", B);
  writeFileSync(join(seed, "file.txt"), "branch\n");
  sh(seed, "commit", "-qam", "work");
  sh(seed, "push", "-q", "origin", B);
  const runDir = join(root, "runs", "issue-1");
  const workdir = join(runDir, "work");
  const prepare = (git = new GitOps(ident), cloneUrl = remote) => git.prepareWorkspace({ cloneUrl, workdir, baseBranch: "main", branch: B });
  const assertOnBranch = () => {
    assert.equal(sh(workdir, "rev-parse", "--abbrev-ref", "HEAD"), B);
    assert.equal(readFileSync(join(workdir, "file.txt"), "utf8"), "branch\n");
    assert.equal(sh(workdir, "status", "--porcelain"), "");
  };
  return { root, remote, runDir, workdir, prepare, assertOnBranch };
}

/**
 * clone が途中（checkout の前）で止まる偽の git。release を作ると、main を checkout して終わる。
 * 呼び出し元が強制終了された後に、残った git が後で終わる想定
 */
function slowCloneGit(root: string) {
  const bin = join(root, "bin");
  mkdirSync(bin);
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const [started, release, done] = ["started", "release", "done"].map((f) => join(root, f)) as [string, string, string];
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh
if [ "$1" != clone ]; then exec '${real}' "$@"; fi
for dest; do :; done
shift
'${real}' clone -q --no-checkout "$@" || exit 1
: > '${started}'
i=0
while [ ! -e '${release}' ] && [ $i -lt 600 ]; do sleep 0.05; i=$((i+1)); done
'${real}' -C "$dest" checkout -q -f main >/dev/null 2>&1
: > '${done}'
`,
    { mode: 0o755 },
  );
  return { env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}` }, started, release, done };
}

describe("GitOps: clone の途中の強制終了", { timeout: 60_000 }, () => {
  it("残った git が後で終わっても、再起動して用意した作業ツリーは変わらない", async () => {
    const s = setup();
    const fake = slowCloneGit(s.root);
    const code = `
      import { GitOps } from ${JSON.stringify(MODULE)};
      await new GitOps(${JSON.stringify(ident)}).prepareWorkspace(${JSON.stringify({ cloneUrl: s.remote, workdir: s.workdir, baseBranch: "main", branch: B })});
    `;
    const first = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code], { cwd: import.meta.dirname, env: fake.env, stdio: ["ignore", "ignore", "inherit"] });
    const closed = new Promise<void>((r) => first.on("close", () => r()));
    try {
      await until(() => existsSync(fake.started), "clone の開始");
      first.kill("SIGKILL");
      await closed;

      await s.prepare(); // 再起動
      s.assertOnBranch();
    } finally {
      first.kill("SIGKILL");
      writeFileSync(fake.release, "");
    }
    await until(() => existsSync(fake.done), "残った git の終了");
    s.assertOnBranch();
  });

  it("clone が終わるまで、work/ は作られない", async () => {
    const s = setup();
    const fake = slowCloneGit(s.root);
    const running = s.prepare(new GitOps(ident, { env: fake.env }));
    try {
      await until(() => existsSync(fake.started), "clone の開始");
      assert.equal(existsSync(join(s.workdir, ".git")), false);
    } finally {
      writeFileSync(fake.release, "");
      await running;
    }
    s.assertOnBranch();
    assert.deepEqual(readdirSync(s.runDir), ["work"], "一時ディレクトリを残さない");
  });

  it("前の clone の作りかけが残っていても、用意できる", async () => {
    const s = setup();
    const fake = slowCloneGit(s.root);
    const controlled = s.prepare(new GitOps(ident, { env: fake.env, timeoutMs: 20_000 }));
    // 強制終了された想定。作りかけを、そのまま別の場所に写して残す
    await until(() => existsSync(fake.started), "clone の開始");
    const partial = readdirSync(s.runDir);
    const copy = join(s.root, "partial");
    mkdirSync(copy);
    for (const name of partial) execFileSync("cp", ["-R", join(s.runDir, name), join(copy, name)]);
    writeFileSync(fake.release, "");
    await controlled;
    execFileSync("rm", ["-rf", s.runDir]);
    mkdirSync(s.runDir, { recursive: true });
    for (const name of partial) execFileSync("cp", ["-R", join(copy, name), join(s.runDir, name)]);
    assert.equal(existsSync(join(s.workdir, ".git")), false, "前提: work/ は、まだ clone ではない");

    await s.prepare();
    s.assertOnBranch();
  });

  it("clone に失敗したら、work/ も一時ディレクトリも残さず、次は clone からやり直せる", async () => {
    const s = setup();
    await assert.rejects(s.prepare(undefined, join(s.root, "missing.git")), /git clone に失敗しました/);
    assert.deepEqual(existsSync(s.runDir) ? readdirSync(s.runDir) : [], []);
    await s.prepare();
    s.assertOnBranch();
  });

  it("空の work/ があっても、用意できる", async () => {
    const s = setup();
    mkdirSync(s.workdir, { recursive: true });
    await s.prepare();
    s.assertOnBranch();
  });

  it("clone ではない中身がある work/ は、失敗しても消さない", async () => {
    const s = setup();
    mkdirSync(s.workdir, { recursive: true });
    writeFileSync(join(s.workdir, "memo.txt"), "人が置いたもの\n");
    await assert.rejects(s.prepare());
    assert.equal(readFileSync(join(s.workdir, "memo.txt"), "utf8"), "人が置いたもの\n");
  });
});
