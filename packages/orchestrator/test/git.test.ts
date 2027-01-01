import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { GitOps } from "../src/orchestrator/git.js";

const sh = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, encoding: "utf8" }).trim();
const B = "ai/issue-1";

function setup() {
  const root = mkdtempSync(join(tmpdir(), "git-"));
  const remote = join(root, "remote.git");
  const wd = join(root, "work");
  sh(root, "init", "-q", "--bare", "-b", "main", remote);
  sh(root, "clone", "-q", remote, wd);
  sh(wd, "checkout", "-q", "-b", B);
  writeFileSync(join(wd, "spec.md"), "v1\n");
  writeFileSync(join(wd, "other.txt"), "v1\n");
  sh(wd, "add", ".");
  sh(wd, "commit", "-q", "-m", "init");
  sh(wd, "push", "-q", "origin", B);
  const git = new GitOps({ userName: "o", userEmail: "o@o" });
  const reflect = async (key: string, path = "spec.md") => {
    writeFileSync(join(wd, path), `${key}\n`);
    return git.commit(wd, `docs(spec): x\n\nApproved-by: kaz29\nReply-Key: ${key}`, [path]);
  };
  const read = (p: string) => readFileSync(join(wd, p), "utf8");
  return { wd, git, reflect, read, head: () => sh(wd, "rev-parse", "HEAD") };
}

describe("GitOps: 回答の反映", () => {
  it("clone に仕込まれた hook や fsmonitor を実行しない", async () => {
    const s = setup();
    const evil = join(s.wd, ".git", "evil");
    const ran = join(s.wd, "..", "ran");
    writeFileSync(evil, `#!/bin/sh\necho x >> '${ran}'\n`, { mode: 0o755 });
    for (const h of ["pre-commit", "commit-msg", "post-commit", "pre-push", "post-checkout"]) copyFileSync(evil, join(s.wd, ".git", "hooks", h));
    sh(s.wd, "config", "core.fsmonitor", evil);
    await s.reflect("u1/1");
    await s.git.push(s.wd, B);
    await s.git.syncBranch(s.wd, B);
    assert.equal(existsSync(ran), false);
  });

  it("Reply-Key は完全一致で探す", async () => {
    const s = setup();
    const sha = await s.reflect("u1/1000");
    assert.equal(await s.git.findReplyCommit(s.wd, "u1/1000"), sha);
    assert.equal(await s.git.findReplyCommit(s.wd, "u1/100"), null);
    assert.equal(await s.git.findReplyCommit(s.wd, "u2/1000"), null);
  });

  it("未 push の反映コミットと仕様の変更だけを捨てる", async () => {
    const s = setup();
    writeFileSync(join(s.wd, "sandbox.txt"), "s\n");
    sh(s.wd, "add", "sandbox.txt");
    sh(s.wd, "commit", "-q", "-m", "sandbox work"); // sandbox の未 push のコミット
    const base = s.head();
    await s.reflect("u1/001");
    writeFileSync(join(s.wd, "spec.md"), "dirty\n");
    writeFileSync(join(s.wd, "other.txt"), "dirty\n");
    await s.git.discardReplyLeftovers(s.wd, B, "u1", "spec.md");
    assert.equal(s.head(), base);
    assert.equal(s.read("spec.md"), "v1\n");
    assert.equal(s.read("other.txt"), "dirty\n", "他のファイルには触れない");
  });

  it("push 済みのコミットと、別の停止のコミットは残す", async () => {
    const s = setup();
    await s.reflect("u1/001");
    await s.git.push(s.wd, B);
    const other = await s.reflect("u2/001");
    await s.git.discardReplyLeftovers(s.wd, B, "u1", "spec.md");
    assert.equal(s.head(), other);
    sh(s.wd, "reset", "-q", "--hard", "HEAD~1");
    await s.git.discardReplyLeftovers(s.wd, B, "u1", "spec.md");
    assert.equal(s.read("spec.md"), "u1/001\n");
  });

  it("新しく作られた仕様ファイルは消し、パスのワイルドカードは展開しない", async () => {
    const s = setup();
    await s.reflect("u1/001", "new.md");
    await s.git.discardReplyLeftovers(s.wd, B, "u1", "new.md");
    assert.equal(existsSync(join(s.wd, "new.md")), false);
    writeFileSync(join(s.wd, "other.txt"), "dirty\n");
    await s.git.discardReplyLeftovers(s.wd, B, "u1", "*");
    assert.equal(s.read("other.txt"), "dirty\n");
  });

  it("commit は指定したパスだけを含める", async () => {
    const s = setup();
    writeFileSync(join(s.wd, "other.txt"), "staged\n");
    sh(s.wd, "add", "other.txt");
    await s.reflect("u1/001");
    assert.equal(sh(s.wd, "show", "--format=", "--name-only", "HEAD"), "spec.md");
  });
});

describe("GitOps: 応答しないリモート", () => {
  const SSH_URL = "ssh://git@snpa.invalid/x.git";
  const saved = process.env.GIT_SSH_COMMAND;
  afterEach(() => {
    if (saved === undefined) delete process.env.GIT_SSH_COMMAND;
    else process.env.GIT_SSH_COMMAND = saved;
  });

  /** ssh の代わりに動くスクリプトを置く。起動されると、PID と GIT_TERMINAL_PROMPT、端末の有無を書き残す */
  function fakeSsh(root: string, then: string) {
    const seen = join(root, "ssh-seen");
    const script = join(root, "fake-ssh");
    const tty = "$( (: < /dev/tty) 2>/dev/null && echo tty || echo notty)";
    writeFileSync(script, `#!/bin/sh\necho "$$ prompt=\${GIT_TERMINAL_PROMPT:-unset} ${tty}" >> '${seen}'\n${then}\n`, { mode: 0o755 });
    process.env.GIT_SSH_COMMAND = script;
    return () => readFileSync(seen, "utf8").trim().split("\n").map((l) => l.split(" "));
  }
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  /** SIGKILL を送っても、OS が片付けるまでの少しの間は PID が残る。残ったままなら、その PID を返す */
  const remaining = async (pids: number[]) => {
    const deadline = Date.now() + 5_000;
    while (pids.some(alive) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    return pids.filter(alive);
  };
  const hung = (root: string) => fakeSsh(root, "exec sleep 600");
  const quick = new GitOps({ userName: "o", userEmail: "o@o" }, { timeoutMs: 1_000 });

  it("fetch が止まったままなら、上限で打ち切り、ssh も残さない", async () => {
    const s = setup();
    sh(s.wd, "remote", "set-url", "origin", SSH_URL);
    const seen = hung(join(s.wd, ".."));
    const t0 = Date.now();
    await assert.rejects(quick.syncBranch(s.wd, B), /git fetch が 1 秒以内に終わりませんでした/);
    assert.ok(Date.now() - t0 < 10_000, "ssh の終了を待たずに戻る");
    const pids = seen().map(([pid]) => Number(pid));
    assert.ok(pids.length > 0);
    assert.deepEqual(await remaining(pids), []);
  });

  it("clone が止まったままなら、上限で打ち切り、作りかけの clone を残さない", async () => {
    const root = mkdtempSync(join(tmpdir(), "git-"));
    const seen = hung(root);
    const workdir = join(root, "runs", "r1", "work");
    await assert.rejects(
      quick.prepareWorkspace({ cloneUrl: SSH_URL, workdir, baseBranch: "main", branch: B }),
      /git clone が 1 秒以内に終わりませんでした/,
    );
    assert.equal(existsSync(join(workdir, ".git")), false, "残ると、次は clone を省いてしまう");
    assert.deepEqual(await remaining(seen().map(([pid]) => Number(pid))), []);
  });

  it("git の途中でプロセスが終わるなら、git と ssh を残さない", async () => {
    const s = setup();
    sh(s.wd, "remote", "set-url", "origin", SSH_URL);
    const seen = hung(join(s.wd, ".."));
    // 時間で区切ると、ssh の起動が遅いときに記録が無いまま終わるので、記録が 1 行書かれたのを見てから終わらせる
    const code = `
      import { existsSync, readFileSync } from "node:fs";
      import { GitOps } from ${JSON.stringify(join(import.meta.dirname, "../src/orchestrator/git.ts"))};
      new GitOps({ userName: "o", userEmail: "o@o" }).syncBranch(${JSON.stringify(s.wd)}, ${JSON.stringify(B)}).catch(() => {});
      const record = ${JSON.stringify(join(s.wd, "..", "ssh-seen"))};
      const deadline = Date.now() + 30_000;
      setInterval(() => {
        if (existsSync(record) && readFileSync(record, "utf8").includes("\\n")) process.exit(0);
        if (Date.now() > deadline) process.exit(1);
      }, 20);
    `;
    execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code], { cwd: join(import.meta.dirname, "..") });
    const pids = seen().map(([pid]) => Number(pid));
    assert.ok(pids.length > 0);
    assert.deepEqual(await remaining(pids), []);
  });

  it("push の上限は、呼び出しごとに短くできる", { timeout: 20_000 }, async () => {
    const s = setup();
    sh(s.wd, "remote", "set-url", "origin", SSH_URL);
    fakeSsh(join(s.wd, ".."), "exec sleep 60");
    await assert.rejects(s.git.push(s.wd, B, 1_000), /git push が 1 秒以内に終わりませんでした/);
  });

  it("パスワードなどを聞かずに失敗させる（clone でも、その後の操作でも）", async () => {
    const s = setup();
    const root = join(s.wd, "..");
    sh(s.wd, "remote", "set-url", "origin", SSH_URL);
    const seen = fakeSsh(root, "exit 1");
    await assert.rejects(s.git.syncBranch(s.wd, B));
    await assert.rejects(s.git.prepareWorkspace({ cloneUrl: SSH_URL, workdir: join(root, "w2"), baseBranch: "main", branch: B }));
    const lines = seen();
    assert.ok(lines.length >= 2);
    for (const [, prompt, tty] of lines) assert.deepEqual([prompt, tty], ["prompt=0", "notty"]);
  });
});

/** 作業ブランチを準備し直す（ai:ready の付け直し） */
describe("GitOps: 付け直しの準備は、書きかけの変更を捨てる", () => {
  /** main も用意し、追跡しているファイルの変更、ステージ済みの追加、追跡していないファイルを残す */
  function withLeftovers() {
    const s = setup();
    sh(s.wd, "push", "-q", "origin", `${B}:main`);
    writeFileSync(join(s.wd, "spec.md"), "書きかけ\n");
    writeFileSync(join(s.wd, "staged.txt"), "ステージ済み\n");
    sh(s.wd, "add", "staged.txt");
    mkdirSync(join(s.wd, "new-dir"));
    writeFileSync(join(s.wd, "new-dir", "untracked.txt"), "追跡していない\n");
    const remote = join(s.wd, "..", "remote.git");
    const left: string[] = [];
    const prepare = () => s.git.prepareWorkspace({ cloneUrl: remote, workdir: s.wd, baseBranch: "main", branch: B, onLeft: (what, error) => left.push(`${what}: ${error}`) });
    /** 人が別の clone から、作業ブランチにコミットを push する */
    const humanPush = (path: string, content: string) => {
      const other = join(s.wd, "..", "human");
      sh(join(s.wd, ".."), "clone", "-q", "-b", B, remote, other);
      writeFileSync(join(other, path), content);
      sh(other, "add", path);
      sh(other, "commit", "-q", "-m", "human");
      sh(other, "push", "-q");
      return sh(other, "rev-parse", "HEAD");
    };
    const assertClean = () => {
      assert.equal(sh(s.wd, "status", "--porcelain", "--untracked-files=all"), "");
      assert.equal(existsSync(join(s.wd, "staged.txt")), false);
      assert.equal(existsSync(join(s.wd, "new-dir", "untracked.txt")), false);
      assert.equal(sh(s.wd, "stash", "list"), "", "stash には残さない");
    };
    return { ...s, prepare, humanPush, assertClean, left };
  }

  it("リモートが進んでいなくても捨てる", async () => {
    const s = withLeftovers();
    await s.prepare();
    s.assertClean();
    assert.equal(s.read("spec.md"), "v1\n");
  });

  it("書きかけと同じファイルがリモートで変わっていても、準備できる", async () => {
    const s = withLeftovers();
    const sha = s.humanPush("spec.md", "人の変更\n");
    await s.prepare();
    s.assertClean();
    assert.deepEqual([s.head(), s.read("spec.md")], [sha, "人の変更\n"]);
  });

  it("追跡していないファイルと同じ名前のファイルがリモートにあっても、準備できる", async () => {
    const s = withLeftovers();
    s.humanPush("staged.txt", "人の追加\n");
    await s.prepare();
    assert.equal(s.read("staged.txt"), "人の追加\n");
    assert.equal(sh(s.wd, "status", "--porcelain", "--untracked-files=all"), "");
  });

  it("中に作られた別のリポジトリも捨て、無視されるファイルは残す", async () => {
    const s = withLeftovers();
    writeFileSync(join(s.wd, ".git", "info", "exclude"), "ignored.txt\n");
    writeFileSync(join(s.wd, "ignored.txt"), "無視される\n");
    sh(s.wd, "init", "-q", "nested");
    writeFileSync(join(s.wd, "nested", "a.txt"), "a\n");
    await s.prepare();
    s.assertClean();
    assert.deepEqual([existsSync(join(s.wd, "nested")), s.read("ignored.txt")], [false, "無視される\n"]);
  });

  it("追跡していない .gitignore が隠していたファイルも捨てる", async () => {
    const s = withLeftovers();
    mkdirSync(join(s.wd, "sub"));
    writeFileSync(join(s.wd, "sub", ".gitignore"), "hidden.txt\n");
    writeFileSync(join(s.wd, "sub", "hidden.txt"), "隠れている\n");
    await s.prepare();
    s.assertClean();
    assert.equal(existsSync(join(s.wd, "sub", "hidden.txt")), false);
  });

  it("ステージ済みだった内容を、git の中にも残さない", async () => {
    const s = withLeftovers();
    const blob = sh(s.wd, "rev-parse", ":staged.txt");
    await s.prepare();
    assert.throws(() => sh(s.wd, "cat-file", "-e", blob));
    assert.deepEqual(s.left, []);
  });

  it("消せないディレクトリがあっても、知らせて準備を続ける", { skip: process.getuid?.() === 0 && "root は権限に関係なく消せる" }, async () => {
    const s = withLeftovers();
    const stuck = join(s.wd, "stuck");
    mkdirSync(stuck);
    writeFileSync(join(stuck, "a.txt"), "a\n");
    chmodSync(stuck, 0o555);
    try {
      const sha = s.humanPush("spec.md", "人の変更\n");
      await s.prepare();
      assert.deepEqual([s.head(), s.read("spec.md"), existsSync(join(s.wd, "staged.txt"))], [sha, "人の変更\n", false]);
      assert.match(s.left.join("\n"), /^files: .*stuck/);
    } finally {
      chmodSync(stuck, 0o755);
    }
  });

  it("リモートの作業ブランチが消されていても、捨てて base から作り直す", async () => {
    const s = withLeftovers();
    sh(s.wd, "push", "-q", "origin", "--delete", B);
    await s.prepare();
    s.assertClean();
    assert.equal(s.read("spec.md"), "v1\n");
  });
});
