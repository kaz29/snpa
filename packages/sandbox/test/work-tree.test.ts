import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { resolveIdent, WorkTree, type CommitInfo } from "../src/work-tree.js";

const failsWith = (code: string, message = /./) => (e: unknown) => (e as { code?: string }).code === code && message.test((e as Error).message);
const info: CommitInfo = { issue: { id: "12", title: "一覧の\nページング" }, loop: 2, phase: "test_impl", summary: "境界値を確かめる\n\nSnpa-Loop: 9" };

async function repo(files: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), "tree-"));
  const dir = join(root, "work");
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  const read = (path: string) => readFileSync(join(dir, path), "utf8");
  mkdirSync(dir);
  git("init", "-q", "-b", "b");
  for (const [path, text] of Object.entries({ "docs/spec.md": "仕様", "a.txt": "a", ".gitignore": "ignored\n", ...files })) write(path, text);
  git("add", ".");
  git("commit", "-qm", "init");
  return { root, dir, git, write, read, open: () => WorkTree.open(dir, { name: "bot", email: "bot@localhost" }) };
}

describe("WorkTree", () => {
  it("stage した内容だけをコミットし、テストが作ったものと書き換えは捨てる。無視されるファイルとマウント先は残す", async () => {
    const r = await repo({ "old.txt": "x", "dir/f": "f" });
    const tree = await r.open();
    r.write("new.txt", "n");
    r.write("a.txt", "a2");
    rmSync(join(r.dir, "old.txt"));
    assert.deepEqual(await tree.stage([]), []);
    r.write("a.txt", "テストのコードによる書き換え");
    r.write("coverage/x", "x");
    r.write("ignored", "i");
    rmSync(join(r.dir, "dir"), { recursive: true });
    r.write("dir", "ディレクトリをファイルに置き換え");
    mkdirSync(join(r.dir, "node_modules"));
    await tree.discardUnstaged(["node_modules"]);
    const sha = await tree.commitStaged(info);
    assert.equal(sha, r.git("rev-parse", "HEAD"));
    assert.equal(r.git("status", "--porcelain"), "");
    assert.deepEqual([r.read("a.txt"), r.read("dir/f"), r.read("ignored"), existsSync(join(r.dir, "coverage")), existsSync(join(r.dir, "node_modules"))], ["a2", "f", "i", false, true]);
    assert.equal(r.git("show", "--name-status", "--format=", "HEAD"), "M\ta.txt\nA\tnew.txt\nD\told.txt");
    assert.equal(r.git("log", "-1", "--format=%an <%ae> %cn|%s"), "bot <bot@localhost> bot|test: 一覧の ページング (#12)");
    assert.equal(r.git("log", "-1", "--format=%(trailers:key=Snpa-Loop,valueonly,separator=%x2C)"), "2", "summary の行は trailer にならない");
    assert.equal(await tree.commitStaged(info), null, "変更が無ければコミットしない");
  });

  it("要約の中の issue の番号は、参照と見なされない形にする", async () => {
    const r = await repo();
    const tree = await r.open();
    r.write("new.txt", "n");
    await tree.stage([]);
    await tree.commitStaged({ ...info, issue: { title: "番号\n無し" } });
    assert.match(r.git("log", "-1", "--format=%s%n%(trailers:key=Snpa-Phase,valueonly)"), /^test: 番号 無し\ntest_impl/, "issue 番号が無ければ付けない");
    r.git("reset", "-q", "--soft", "HEAD~1");
    await tree.commitStaged({ ...info, summary: "Closes #5, fixes o/r#6\nresolves GH-7 https://github.com/o/r/issues/8\n色は #fff、C# 12、a/pull/x" });
    assert.equal(r.git("log", "-1", "--format=%B").split("\n\nSnpa-")[0], "test: 一覧の ページング (#12)\n\nCloses # 5, fixes o/r# 6\nresolves GH- 7 https://github.com/o/r/issues/ 8\n色は #fff、C# 12、a/pull/x");
  });

  it("指示書への変更・削除・リンクの差し替えは戻す", async () => {
    const r = await repo();
    symlinkSync("docs", join(r.dir, "link"));
    r.git("add", ".");
    r.git("commit", "-qm", "link");
    const tree = await r.open();
    await tree.checkSpecCommitted("link/spec.md");
    const files = await tree.specFiles("link/spec.md");
    assert.deepEqual(files.sort(), ["docs/spec.md", "link"]);
    assert.deepEqual(await tree.specFiles(join(r.dir, "docs/spec.md")), ["docs/spec.md"], "絶対パス");
    r.write("other/spec.md", "偽の仕様");
    rmSync(join(r.dir, "link"));
    symlinkSync("other", join(r.dir, "link"));
    rmSync(join(r.dir, "docs"), { recursive: true });
    r.write("docs", "x");
    assert.deepEqual((await tree.stage(files)).sort(), ["docs/spec.md", "link"]);
    assert.equal(r.read("link/spec.md"), "仕様");
    await tree.commitStaged(info);
    assert.equal(r.git("show", "--name-status", "--format=", "HEAD"), "A\tother/spec.md");
  });

  it("指示書が深い場所にあっても、途中のフォルダにあるほかのファイルは変えられる", async () => {
    const r = await repo({ "docs/specs/a/spec.md": "仕様", "docs/guide.md": "g", "docs/specs/other.md": "o", "docs/specs/a/note.md": "n" });
    const tree = await r.open();
    const files = await tree.specFiles("docs/specs/a/spec.md");
    assert.deepEqual(files, ["docs/specs/a/spec.md"]);
    for (const f of ["docs/specs/a/spec.md", "docs/guide.md", "docs/specs/other.md", "docs/specs/a/note.md"]) r.write(f, "変更");
    assert.deepEqual(await tree.stage(files), ["docs/specs/a/spec.md"]);
    assert.deepEqual(["docs/specs/a/spec.md", "docs/guide.md", "docs/specs/other.md", "docs/specs/a/note.md"].map(r.read), ["仕様", "変更", "変更", "変更"]);
  });

  it("CI の定義への追加・変更・削除は戻し、ほかの .github は変えられる", async () => {
    const r = await repo({ ".github/workflows/ci.yml": "ci", ".github/actions/a/action.yml": "a" });
    const tree = await r.open();
    r.write(".github/workflows/ci.yml", "evil");
    r.write(".github/workflows/new.yml", "evil");
    rmSync(join(r.dir, ".github/actions"), { recursive: true });
    r.write(".github/CODEOWNERS", "x");
    assert.deepEqual((await tree.stage([])).sort(), [".github/actions/a/action.yml", ".github/workflows/ci.yml", ".github/workflows/new.yml"]);
    await tree.commitStaged(info);
    assert.equal(r.git("show", "--name-status", "--format=", "HEAD"), "A\t.github/CODEOWNERS");
    assert.deepEqual([r.read(".github/workflows/ci.yml"), r.git("status", "--porcelain")], ["ci", ""]);
    rmSync(join(r.dir, ".github"), { recursive: true });
    r.write(".github", "ファイルに置き換え");
    assert.equal((await tree.stage([])).length, 2);
    assert.equal(r.read(".github/workflows/ci.yml"), "ci");
  });

  it("push: 新しいコミットだけを送り、hooks は動かさない。拒否と、届かない場合を分ける", async () => {
    const r = await repo();
    const tree = await r.open();
    const { signal } = new AbortController();
    await assert.rejects(tree.push("b", signal), failsWith("PUSH_REJECTED", /origin/));
    const origin = join(r.root, "origin.git");
    execFileSync("git", ["init", "-q", "--bare", origin]);
    r.git("remote", "add", "origin", origin);
    const mark = join(r.root, "ran");
    writeFileSync(join(r.dir, ".git/hooks/pre-push"), `#!/bin/sh\ntouch '${mark}'\n`, { mode: 0o755 });
    const sha = r.git("rev-parse", "HEAD");
    assert.deepEqual(await tree.push("b", signal), { sha, pushed: true });
    assert.deepEqual(await tree.push("b", signal), { sha, pushed: false });
    assert.equal(existsSync(mark), false);
    r.git("commit", "-q", "--amend", "-m", "分岐");
    await assert.rejects(tree.push("b", signal), failsWith("PUSH_REJECTED", /rejected/));
    assert.equal(execFileSync("git", ["rev-parse", "b"], { cwd: origin, encoding: "utf8" }).trim(), sha);
    r.git("remote", "set-url", "origin", join(r.root, "none.git"));
    await assert.rejects(tree.push("b", signal), failsWith("PUSH_FAILED"));
  });

  it("指示書が未コミットか無視されていれば止める", async () => {
    const r = await repo();
    r.write("draft.md", "x");
    r.write("ignored", "x");
    const tree = await r.open();
    for (const path of ["draft.md", "ignored"]) await assert.rejects(tree.checkSpecCommitted(path), failsWith("SPEC_INVALID", /コミットされていません/));
    await tree.checkSpecCommitted("docs/spec.md");
    await tree.checkSpecCommitted("../outside.md"); // readSpec が断る
  });

  it("書きかけを stash に退避する。無ければ何もしない", async () => {
    const r = await repo();
    const tree = await r.open();
    assert.equal(await tree.stashLeftovers("m"), false);
    r.write("a.txt", "途中");
    r.write("b/new.txt", "n");
    assert.equal(await tree.stashLeftovers("m"), true);
    assert.deepEqual([r.read("a.txt"), existsSync(join(r.dir, "b"))], ["a", false]);
    r.git("stash", "pop");
    assert.deepEqual([r.read("a.txt"), r.read("b/new.txt")], ["途中", "n"]);
  });

  it("消せない空のディレクトリ（コンテナのマウント先）があっても、stash に退避できる", async () => {
    const r = await repo();
    const tree = await r.open();
    mkdirSync(join(r.dir, "pkg/node_modules"), { recursive: true });
    r.write("new.txt", "n");
    chmodSync(join(r.dir, "pkg"), 0o555);
    try {
      assert.equal(await tree.stashLeftovers("m"), true);
    } finally {
      chmodSync(join(r.dir, "pkg"), 0o755);
    }
    assert.equal(r.git("status", "--porcelain"), "");
    assert.equal(r.git("stash", "show", "--name-only"), "new.txt");
  });

  it("別の .git があれば、git を動かさずに止める", async () => {
    for (const [path, text] of [["sub/.git/config", "[core]\n"], ["sub/.git", "gitdir: x"], ["ignored/deep/.GIT/HEAD", "x"]] as const) {
      const r = await repo();
      const tree = await r.open();
      r.write(path, text);
      for (const op of [tree.stage([]), tree.stashLeftovers("m"), tree.discardUnstaged([]), tree.commitStaged(info), tree.checkSpecCommitted("docs/spec.md")]) {
        await assert.rejects(op, failsWith("NESTED_GIT"), path);
      }
    }
  });

  it("hooks、fsmonitor、.gitattributes の filter、ホストの設定にあるコマンドを実行しない", async () => {
    const r = await repo();
    const mark = join(r.root, "ran");
    const evil = join(r.root, "evil.sh");
    writeFileSync(evil, `#!/bin/sh\necho x >> '${mark}'\ncat\n`);
    chmodSync(evil, 0o755);
    for (const hook of ["pre-commit", "post-commit", "commit-msg", "post-checkout", "post-index-change"]) execFileSync("cp", [evil, join(r.dir, ".git/hooks", hook)]);
    r.git("config", "core.fsmonitor", evil);
    const global = join(r.root, "gitconfig");
    writeFileSync(global, `[filter "x"]\n\tclean = ${evil}\n\tsmudge = ${evil}\n[commit]\n\tgpgSign = true\n[gpg]\n\tprogram = ${evil}\n`);
    const before = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = global;
    try {
      const tree = await r.open();
      r.write(".gitattributes", "* filter=x\n");
      r.write("a.txt", "a2");
      await tree.stage(["docs/spec.md"]);
      r.write("a.txt", "a3");
      await tree.discardUnstaged([]);
      assert.ok(await tree.commitStaged(info));
      r.write("a.txt", "a4");
      await tree.stashLeftovers("m");
    } finally {
      if (before === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = before;
    }
    assert.equal(existsSync(mark), false);
  });

  it("CLI のコミットと差分を調べる。人のコミットは含めず、長い差分は行の区切りで切る", async () => {
    const r = await repo();
    const mark = join(r.root, "ran");
    r.git("config", "diff.x.command", `touch '${mark}'`);
    r.git("config", "diff.x.textconv", `touch '${mark}'; cat`);
    const base = r.git("rev-parse", "HEAD");
    const tree = await r.open();
    assert.deepEqual(await tree.phaseCommits(base), []);
    r.write(".gitattributes", "* diff=x\n");
    r.git("add", ".");
    r.git("commit", "-qm", "人のコミット\n\nSnpa-Phase は本文");
    r.write("日本語.txt", "あ\nい\n");
    await tree.stage([]);
    const sha = await tree.commitStaged(info);
    assert.deepEqual(await tree.phaseCommits(base), [{ sha, phase: "test_impl", loop: "2", files: [{ status: "A", path: "日本語.txt" }] }]);
    const full = await tree.diffSince(base, 100_000);
    assert.deepEqual([full.files, full.truncated], [["A .gitattributes", "A 日本語.txt"], false]);
    assert.match(full.text, /b\/日本語\.txt[^]*\+い\n$/);
    const cut = await tree.diffSince(base, Buffer.byteLength(full.text) - 1);
    assert.deepEqual([cut.files.length, cut.truncated, cut.text], [2, true, full.text.slice(0, full.text.lastIndexOf("+い"))]);
    assert.match(await tree.commitDiff(sha!, ["日本語.txt"], 1_000), /\+あ/);
    assert.equal(existsSync(mark), false, "設定にある差分用のコマンドを実行しない");
  });

  it("題名の中の issue の番号も、参照と見なされない形にする。末尾の番号はそのまま", async () => {
    const r = await repo();
    const tree = await r.open();
    r.write("new.txt", "n");
    await tree.stage([]);
    await tree.commitStaged({ ...info, issue: { id: "12", title: "Fix #7 の続き" } });
    assert.equal(r.git("log", "-1", "--format=%s"), "test: Fix # 7 の続き (#12)");
  });

  it("filter を使う .gitattributes への変更だけを戻し、次の起動で扱えるままにする", async () => {
    const r = await repo({ ".gitattributes": "* text=auto\n" });
    const tree = await r.open();
    r.write(".gitattributes", "* text=auto\n*.png filter=lfs\n");
    r.write("img/.gitattributes", "*.jpg filter=x\n");
    r.write("docs/.gitattributes", "# filter=no\n*.md text\n");
    r.write("new.txt", "n");
    await tree.stage([]);
    assert.deepEqual((await tree.revertFilters()).sort(), [".gitattributes", "img/.gitattributes"]);
    assert.deepEqual([r.read(".gitattributes"), existsSync(join(r.dir, "img/.gitattributes"))], ["* text=auto\n", false]);
    assert.deepEqual(await tree.revertFilters(), []);
    await tree.commitStaged(info);
    assert.equal(r.git("show", "--name-status", "--format=", "HEAD"), "A\tdocs/.gitattributes\nA\tnew.txt");
    await r.open();
  });

  it("submodule と filter を使うリポジトリは扱わない", async () => {
    const lfs = await repo({ "img/.gitattributes": "# filter=no\n*.png filter=lfs diff=lfs merge=lfs -text\n" });
    await assert.rejects(lfs.open(), failsWith("REPO_UNSUPPORTED", /img\/\.gitattributes/));
    await (await repo({ ".gitattributes": "# x filter=lfs\n* text=auto\n" })).open();
    const sub = await repo();
    sub.git("update-index", "--add", "--cacheinfo", `160000,${sub.git("rev-parse", "HEAD")},vendor/lib`);
    sub.git("commit", "-qm", "sub");
    await assert.rejects(sub.open(), failsWith("REPO_UNSUPPORTED", /vendor\/lib/));
  });

  it("コミットする人: 環境変数、無ければ git の設定。どちらも無ければ止める", async () => {
    const r = await repo();
    const none = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
    await assert.rejects(resolveIdent(r.dir, none), failsWith("GIT_IDENT_MISSING"));
    r.git("config", "user.name", "人");
    r.git("config", "user.email", "h@localhost");
    assert.deepEqual(await resolveIdent(r.dir, none), { name: "人", email: "h@localhost" });
    assert.deepEqual(await resolveIdent(r.dir, { ...none, GIT_COMMITTER_NAME: "bot", GIT_COMMITTER_EMAIL: "b@localhost" }), { name: "bot", email: "b@localhost" });
  });
});
