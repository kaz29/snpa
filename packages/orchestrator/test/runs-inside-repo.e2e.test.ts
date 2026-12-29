import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { T, body, requestOf, settle, setup, sh } from "./helpers.js";

/* runsRoot が対象リポジトリの中（.snpa/runs）にあっても、run が動く（docs/specs/issue-201.md） */

describe("リポジトリの中の runsRoot", () => {
  it("issue を 1 件処理して push でき、親のリポジトリの git の設定は拾わず、親も変えない", T, async () => {
    const parent = realpathSync(mkdtempSync(join(tmpdir(), "parent-")));
    sh(parent, "init", "-q", "-b", "work");
    sh(parent, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init");
    mkdirSync(join(parent, ".snpa"));
    writeFileSync(join(parent, ".snpa/.gitignore"), "*\n");
    const runsRoot = join(parent, ".snpa/runs");
    const s = setup({ runsRoot });
    // 親の設定を拾うと、clone、fetch、push がリモートに届かなくなる
    sh(parent, "config", "protocol.file.allow", "never");
    sh(parent, "config", "url./nonexistent/.insteadOf", s.config.repo.cloneUrl);
    const head = sh(parent, "rev-parse", "HEAD");

    s.tracker.add({ number: 1, title: "[ok]", body, labels: ["ai:ready"] });
    const cwd = process.cwd();
    process.chdir(parent); // snpa start は、対象リポジトリの中で起動する
    try {
      await settle(s.orch);
    } finally {
      process.chdir(cwd);
    }

    assert.ok(s.tracker.labelsOf("1").includes("ai:review"), s.tracker.lastComment("1")?.body);
    const { git, workdir } = requestOf(s, 1);
    assert.ok(workdir.startsWith(`${runsRoot}/`), workdir);
    const pushed = execFileSync("git", ["--git-dir", s.config.repo.cloneUrl, "rev-parse", `refs/heads/${git.branch}`], { encoding: "utf8" }).trim();
    assert.equal(pushed, sh(workdir, "rev-parse", "HEAD"), "作業ブランチが push されている");
    assert.equal(sh(parent, "rev-parse", "HEAD"), head);
    assert.equal(sh(parent, "status", "--porcelain", "--untracked-files=all"), "");
    assert.equal(sh(parent, "branch", "--format=%(refname:short)"), "work");
  });
});
