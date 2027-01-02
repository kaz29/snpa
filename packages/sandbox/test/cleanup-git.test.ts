import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { describe, it } from "node:test";
import { WorkTree } from "../src/work-tree.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const REAL_GIT = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
const MODULE = new URL("../src/work-tree.ts", import.meta.url).href;

describe("書きかけを退避する git", () => {
  it("終わらないまま CLI が終了したら、git も止める。clone を変え続けない", { timeout: 30_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), "cleanup-git-"));
    const dir = join(root, "work");
    mkdirSync(dir);
    const git = (...args: string[]) => execFileSync(REAL_GIT, ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir });
    git("init", "-q", "-b", "b");
    git("commit", "-q", "--allow-empty", "-m", "init");
    writeFileSync(join(dir, "new.txt"), "書きかけ");
    const [started, stopped, release] = ["started", "stopped", "release"].map((f) => join(root, f)) as [string, string, string];
    // stash だけは、止められるか release ができるまで終わらない偽の git
    writeFileSync(join(root, "git"), `#!/bin/sh
case " $* " in *" stash "*)
  trap ': > "${stopped}"; exit 1' TERM
  : > "${started}"
  while [ ! -e "${release}" ]; do sleep 0.05; done
  exit 0;;
esac
exec '${REAL_GIT}' "$@"
`);
    chmodSync(join(root, "git"), 0o755);
    const code = `
      import { existsSync } from "node:fs";
      import { WorkTree } from ${JSON.stringify(MODULE)};
      const tree = await WorkTree.open(${JSON.stringify(dir)}, { name: "t", email: "t@t" });
      tree.stashLeftovers("m").catch(() => {});
      setInterval(() => existsSync(${JSON.stringify(started)}) && process.exit(0), 20);
    `;
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code], {
      cwd: import.meta.dirname, stdio: "ignore", env: { ...process.env, PATH: `${root}${delimiter}${process.env.PATH}` },
    });
    try {
      assert.equal(await new Promise((done) => child.on("exit", done)), 0);
      for (let i = 0; i < 100 && !existsSync(stopped); i++) await sleep(50);
      assert.ok(existsSync(stopped), "git が動き続けている");
    } finally {
      writeFileSync(release, "");
    }
  });
});

describe("認証情報を git の中から消す処理", () => {
  const TOKEN = "regvalue0123456789abcdefXYZ";
  const SECRETS = [{ tokenEnv: "MY_NPM_PAT", token: TOKEN }];
  const IDENT = { name: "t", email: "t@t" };

  /** トークンを含む書きかけのある clone。fake は、本物の git の前に動かす case の中身 */
  function leaked(fake: (root: string) => string) {
    const root = mkdtempSync(join(tmpdir(), "erase-git-"));
    const dir = join(root, "work");
    const bin = join(root, "bin");
    mkdirSync(dir);
    mkdirSync(bin);
    const git = (...args: string[]) => execFileSync(REAL_GIT, ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    git("init", "-q", "-b", "b");
    git("commit", "-q", "--allow-empty", "-m", "init");
    writeFileSync(join(dir, "leak.txt"), TOKEN);
    const blob = git("hash-object", "leak.txt");
    writeFileSync(join(bin, "git"), `#!/bin/sh\ncase " $* " in\n${fake(root)}\nesac\nexec '${REAL_GIT}' "$@"\n`);
    chmodSync(join(bin, "git"), 0o755);
    const has = () => git("cat-file", "--batch-all-objects", "--batch-check=%(objectname)").split("\n").includes(blob);
    return { root, dir, git, has, path: `${bin}${delimiter}${process.env.PATH}` };
  }

  it("消し終わる前に CLI が終了したら、次の起動で続きを消す", { timeout: 30_000 }, async () => {
    const r = leaked((root) => `*" prune "*) : > "${root}/started"; while [ ! -e "${root}/release" ]; do sleep 0.05; done; exit 1;;`);
    const code = `
      import { existsSync } from "node:fs";
      import { WorkTree } from ${JSON.stringify(MODULE)};
      const tree = await WorkTree.open(${JSON.stringify(r.dir)}, ${JSON.stringify(IDENT)}, ${JSON.stringify(SECRETS)});
      tree.stashLeftovers("m").catch(() => {});
      setInterval(() => existsSync(${JSON.stringify(join(r.root, "started"))}) && process.exit(0), 20);
    `;
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code], {
      cwd: import.meta.dirname, stdio: "ignore", env: { ...process.env, PATH: r.path },
    });
    try {
      assert.equal(await new Promise((done) => child.on("exit", done)), 0);
    } finally {
      writeFileSync(join(r.root, "release"), "");
    }
    assert.equal(r.git("status", "--porcelain"), "", "変更は捨て終わっている");
    assert.ok(r.has(), "まだ消えていない");

    const tree = await WorkTree.open(r.dir, IDENT); // トークンの設定が無くなっていても消す
    assert.equal(await tree.stashLeftovers("m"), false);
    assert.equal(await tree.finishErase(), true);
    assert.equal(r.has(), false);
    assert.equal(await tree.finishErase(), null, "消し終わったら、繰り返さない");
  });

  it("消えたかを確かめる git がシグナルで落ちたら、消せていないものとして扱う", async () => {
    const r = leaked(() => `*" prune "*|*" cat-file -e "*) kill -HUP $$;;`);
    const before = process.env.PATH;
    process.env.PATH = r.path;
    try {
      const tree = await WorkTree.open(r.dir, IDENT, SECRETS);
      assert.equal(await tree.stashLeftovers("m"), "not-erased");
    } finally {
      process.env.PATH = before;
    }
    assert.ok(r.has());
    assert.equal(await (await WorkTree.open(r.dir, IDENT)).finishErase(), true, "次の起動で消す");
    assert.equal(r.has(), false);
  });
});
