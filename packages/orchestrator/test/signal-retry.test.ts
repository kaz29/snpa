import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { describe, it } from "node:test";
import { CommandProposer } from "../src/adapters/command-proposer.js";
import { GitOps } from "../src/orchestrator/git.js";
import { ProcessRunner } from "../src/orchestrator/runner.js";

/* 別のグループに分かれる前に端末のシグナルで落ちたコマンドの扱い。時機に頼らないよう、偽のコマンドが自分にシグナルを送って落ちる */

const REAL_GIT = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
const sh = (cwd: string, ...a: string[]) => execFileSync(REAL_GIT, ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, encoding: "utf8" }).trim();

/** 呼ばれるたびに引数を記録するコマンドを作る。body では、$root が置き場、$n が何回目の呼び出しかを表す */
function fake(name: string, body: string) {
  const root = mkdtempSync(join(tmpdir(), "retry-"));
  const log = join(root, "log");
  const file = join(root, name);
  writeFileSync(file, `#!/bin/sh\nroot='${root}'\necho "$*" >> '${log}'\nn=$(($(wc -l < '${log}')))\n${body}\n`);
  chmodSync(file, 0o755);
  return { root, file, calls: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []) };
}

/** 偽の git を PATH の先頭に置いた GitOps */
function fakeGit(body: string, timeoutMs?: number) {
  const f = fake("git", body);
  const git = new GitOps({ userName: "o", userEmail: "o@o" }, { env: { ...process.env, PATH: `${f.root}${delimiter}${process.env.PATH}` }, timeoutMs });
  return { git, calls: f.calls };
}

/** 同じ引数の呼び出しは、最初の 1 回だけ SIG$1 で落ちる */
const dieFirst = (sig: string) => `key="$root/died-$(printf '%s' "$*" | cksum | tr ' ' -)"
[ -e "$key" ] || { : > "$key"; kill -s ${sig} $$; }`;
const passGit = `exec '${REAL_GIT}' "$@"`;

function remoteAndWork() {
  const root = mkdtempSync(join(tmpdir(), "retry-git-"));
  const remote = join(root, "remote.git");
  const seed = join(root, "seed");
  sh(root, "init", "-q", "--bare", "-b", "main", remote);
  sh(root, "clone", "-q", remote, seed);
  writeFileSync(join(seed, "spec.md"), "v1\n");
  sh(seed, "add", ".");
  sh(seed, "commit", "-q", "-m", "init");
  sh(seed, "push", "-q", "origin", "HEAD:main");
  return { root, remote, seed };
}

describe("起動の途中で落ちた git", { concurrency: true, timeout: 60_000 }, () => {
  for (const sig of ["HUP", "INT", "TERM"]) {
    it(`SIG${sig} で落ちたら、やり直して、clone から push まで終える`, async () => {
      const r = remoteAndWork();
      const { git } = fakeGit(`${dieFirst(sig)}\n${passGit}`);
      const workdir = join(r.root, "runs", "work");
      const baseSha = await git.prepareWorkspace({ cloneUrl: r.remote, workdir, baseBranch: "main", branch: "ai/issue-1" });
      assert.equal(baseSha, sh(r.seed, "rev-parse", "HEAD"));
      assert.equal(sh(r.remote, "rev-parse", "ai/issue-1"), baseSha);
    });
  }

  it("書きかけを捨てる git が落ちても、やり直して捨てる", async () => {
    const r = remoteAndWork();
    const workdir = join(r.root, "work");
    const opts = { cloneUrl: r.remote, workdir, baseBranch: "main", branch: "ai/issue-1" };
    await new GitOps({ userName: "o", userEmail: "o@o" }).prepareWorkspace(opts);
    writeFileSync(join(workdir, "spec.md"), "書きかけ\n");
    writeFileSync(join(workdir, "new.txt"), "追跡していない\n");
    const left: string[] = [];
    await fakeGit(`${dieFirst("HUP")}\n${passGit}`).git.prepareWorkspace({ ...opts, onLeft: (what) => left.push(what) });
    assert.deepEqual(left, []);
    assert.equal(sh(workdir, "status", "--porcelain", "--untracked-files=all"), "");
  });

  it("シグナルではなく失敗した git は、やり直さない", async () => {
    const { git, calls } = fakeGit("exit 1");
    await assert.rejects(git.headSha(tmpdir()), /git rev-parse に失敗しました/);
    assert.equal(calls().length, 1);
  });

  it("時間切れで止めた git は、やり直さない", async () => {
    const { git, calls } = fakeGit("exec sleep 30", 1_000);
    await assert.rejects(git.headSha(tmpdir()), /git rev-parse が 1 秒以内に終わりませんでした/);
    assert.equal(calls().length, 1);
  });
});

describe("起動の途中で落ちた clean", { concurrency: true, timeout: 60_000 }, () => {
  const runner = (cli: string) =>
    new ProcessRunner({ cli: [cli], git: { userName: "o", userEmail: "o@o" }, killGraceMs: 1_000, stallTimeoutMs: 60_000, monitorIntervalMs: 100 });

  for (const sig of ["HUP", "INT", "TERM"]) {
    it(`SIG${sig} で落ちたら、同じ引数でやり直す`, async () => {
      const f = fake("sandbox", `[ "$n" = 1 ] && kill -s ${sig} $$\nexit 0`);
      const out = join(f.root, "out");
      await runner(f.file).clean(out);
      assert.deepEqual(f.calls(), Array(2).fill(`clean --output-dir ${out}`));
    });
  }

  it("失敗で終わった clean は、やり直さない", async () => {
    const f = fake("sandbox", "exit 10");
    await assert.rejects(runner(f.file).clean(join(f.root, "out")), /終了コード 10/);
    assert.equal(f.calls().length, 1);
  });
});

describe("自分で止めた proposer", { concurrency: true, timeout: 60_000 }, () => {
  const input = { issue: { id: "1", title: "t", body: "", url: "", labels: [] }, blockers: [], specText: "" } as unknown as Parameters<CommandProposer["propose"]>[0];

  it("時間切れで止めたものは、やり直さない", async () => {
    const f = fake("proposer", "exec sleep 30");
    await assert.rejects(new CommandProposer({ command: [f.file], timeoutMs: 1_000 }).propose(input), /proposer timeout/);
    assert.equal(f.calls().length, 1);
  });

  it("中断で止めたものは、やり直さない", async () => {
    const f = fake("proposer", ": > \"$root/started\"\nexec sleep 30");
    const ac = new AbortController();
    const done = assert.rejects(new CommandProposer({ command: [f.file], timeoutMs: 60_000 }).propose(input, ac.signal), /中断/);
    while (!existsSync(join(f.root, "started"))) await new Promise((r) => setTimeout(r, 20));
    ac.abort(new Error("中断"));
    await done;
    assert.equal(f.calls().length, 1);
  });
});
