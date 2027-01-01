import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { WorkTree, type Secret } from "../src/work-tree.js";

/* 後始末（書きかけの退避と破棄）の git と、端末のシグナル。時機に頼らないよう、偽の git がシグナルを送る */

const REAL_GIT = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
const TOKEN = "dummy-registry-token-0123456789";
const SECRETS: Secret[] = [{ tokenEnv: "NPM_TOKEN", token: TOKEN }];
const IDENT = { name: "bot", email: "bot@localhost" };

const path = process.env.PATH;
afterEach(() => void (process.env.PATH = path));

/** コミットのある作業ツリーと、その外の偽の git 置き場 */
function repo() {
  const root = mkdtempSync(join(tmpdir(), "cleanup-git-"));
  const dir = join(root, "work");
  const git = (...args: string[]) => execFileSync(REAL_GIT, ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  mkdirSync(dir);
  git("init", "-q", "-b", "b");
  writeFileSync(join(dir, "a.txt"), "a");
  git("add", ".");
  git("commit", "-qm", "init");
  const log = join(root, "log");
  const bin = join(root, "bin");
  mkdirSync(bin);
  /** body では、$cmd が git のサブコマンド、$root が置き場。そのまま本物の git に渡す。WorkTree.open より先に呼ぶ */
  const fake = (body: string) => {
    writeFileSync(join(bin, "git"), `#!/bin/sh
root='${root}'
cmd=
for a in "$@"; do case "$a" in status|add|diff|cat-file|stash|reset|prune|commit|push|ls-tree|rev-parse|for-each-ref|remote) cmd=$a; break;; esac; done
echo "$cmd $*" >> '${log}'
${body}
exec '${REAL_GIT}' "$@"
`);
    chmodSync(join(bin, "git"), 0o755);
    process.env.PATH = `${bin}${delimiter}${path}`;
  };
  const calls = (cmd: string) => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter((l) => l.startsWith(`${cmd} `)).length : 0);
  /** コミットされていない変更を作る。leak なら、秘密情報を含める */
  const dirty = (leak: boolean) => {
    writeFileSync(join(dir, "a.txt"), "書きかけ");
    writeFileSync(join(dir, "new.txt"), leak ? `token=${TOKEN}\n` : "new\n");
  };
  return { root, dir, bin, git, fake, calls, dirty };
}

/** 同じ引数の git は、最初の 1 回だけ SIG$1 で落ちる */
const dieFirst = (sig: string) => `key="$root/died-$(printf '%s' "$*" | cksum | tr ' ' -)"
[ -e "$key" ] || { : > "$key"; kill -s ${sig} $$; }`;

const blobOf = (r: ReturnType<typeof repo>) => execFileSync(REAL_GIT, ["hash-object", "--stdin"], { cwd: r.dir, input: `token=${TOKEN}\n`, encoding: "utf8" }).trim();

describe("後始末の git が起動の途中で落ちたとき", { timeout: 60_000 }, () => {
  for (const sig of ["HUP", "INT", "TERM"]) {
    it(`書きかけの退避は、git が SIG${sig} で落ちてもやり直して終える。二重には退避しない`, async () => {
      const r = repo();
      r.fake(`[ -e "$root/armed" ] && { ${dieFirst(sig)}; }`);
      const tree = await WorkTree.open(r.dir, IDENT, SECRETS);
      r.dirty(false);
      writeFileSync(join(r.root, "armed"), "");
      assert.equal(await tree.stashLeftovers("m"), true);
      assert.equal(r.git("status", "--porcelain"), "");
      assert.equal(r.git("stash", "list").split("\n").length, 1);
    });
  }

  it("書きかけの破棄は、git が落ちてもやり直して、git の中からも消す", async () => {
    const r = repo();
    r.fake(`[ -e "$root/armed" ] && { ${dieFirst("HUP")}; }`);
    const tree = await WorkTree.open(r.dir, IDENT, SECRETS);
    r.dirty(true);
    writeFileSync(join(r.root, "armed"), "");
    assert.equal(await tree.stashLeftovers("m"), "discarded");
    assert.equal(r.git("status", "--porcelain"), "");
    assert.equal(r.git("stash", "list"), "");
    assert.throws(() => r.git("cat-file", "-e", blobOf(r)));
  });

  it("消せたかを確かめる git が落ちても、消せたことにはしない", async () => {
    const r = repo();
    // prune は何もしないので、秘密情報は git の中に残る
    r.fake(`[ "$cmd" = prune ] && exit 0
case " $* " in *" cat-file -e "*) ${dieFirst("HUP")};; esac`);
    const tree = await WorkTree.open(r.dir, IDENT, SECRETS);
    r.dirty(true);
    assert.equal(await tree.stashLeftovers("m"), "not-erased");
  });

  it("シグナルではなく失敗した git は、やり直さない", async () => {
    const r = repo();
    r.fake(`[ "$cmd" = stash ] && exit 1`);
    const tree = await WorkTree.open(r.dir, IDENT);
    r.dirty(false);
    await assert.rejects(tree.stashLeftovers("m"), /git stash に失敗しました/);
    assert.equal(r.calls("stash"), 1);
  });
});

describe("後始末以外の git", { timeout: 60_000 }, () => {
  it("コミットの対象にする git が落ちたら、やり直さずに失敗する", async () => {
    const r = repo();
    r.fake(`[ "$cmd" = add ] && kill -s HUP $$`);
    const tree = await WorkTree.open(r.dir, IDENT);
    r.dirty(false);
    await assert.rejects(tree.stage([]), /git add に失敗しました/);
    assert.equal(r.calls("add"), 1);
  });

  it("中断で止める push は、シグナルで落ちてもやり直さない", async () => {
    const r = repo();
    const remote = join(r.root, "remote.git");
    execFileSync(REAL_GIT, ["init", "-q", "--bare", remote]);
    r.git("remote", "add", "origin", remote);
    r.fake(`[ "$cmd" = push ] && kill -s HUP $$`);
    const tree = await WorkTree.open(r.dir, IDENT);
    await assert.rejects(tree.push("b", new AbortController().signal), (e: unknown) => (e as { code?: string }).code === "PUSH_FAILED");
    assert.equal(r.calls("push"), 1);
  });
});

describe("後始末の git と端末のシグナル", { concurrency: true, timeout: 60_000 }, () => {
  const MODULE = new URL("../src/work-tree.ts", import.meta.url).href;
  for (const sig of ["HUP", "INT"] as const) {
    for (const leak of [false, true]) {
      it(`${leak ? "破棄" : "退避"}の git は、端末のグループに SIG${sig} が届いても止まらない`, async () => {
        const r = repo();
        // 後始末の間、git を呼んだプロセスのグループ全体にシグナルを送る。同じグループにいれば、git も落ちる
        r.fake(`[ -e "$root/armed" ] && kill -s ${sig} -- "-$PPID"`);
        r.dirty(leak);
        const code = `
          import { writeFileSync } from "node:fs";
          import { WorkTree } from ${JSON.stringify(MODULE)};
          process.on("SIG${sig}", () => {});
          const tree = await WorkTree.open(${JSON.stringify(r.dir)}, ${JSON.stringify(IDENT)}, ${JSON.stringify(SECRETS)});
          writeFileSync(${JSON.stringify(join(r.root, "armed"))}, "");
          console.log(JSON.stringify(await tree.stashLeftovers("m")));
        `;
        const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code], {
          cwd: import.meta.dirname, detached: true, stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d) => (stdout += d));
        child.stderr.on("data", (d) => (stderr += d));
        assert.equal(await new Promise((done) => child.on("close", done)), 0, stderr);
        assert.equal(stdout.trim(), leak ? '"discarded"' : "true");
        assert.equal(r.git("status", "--porcelain"), "");
      });
    }
  }
});
