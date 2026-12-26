import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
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
