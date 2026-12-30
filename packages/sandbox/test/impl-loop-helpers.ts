import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before } from "node:test";
import { parseEventsJsonl, type RunRequest } from "@snpa/common";
import { cacheVolume } from "../src/container.js";
import type { Finding } from "../src/findings.js";
import { inspectClone } from "../src/workspace.js";
import { startFakeGitHub, type FakeGitHub } from "./fake-github.js";
import { caches, cleanUp, commitAll, ids, ok, prepareAnalysis, sh } from "./container-helpers.js";

export const must: Finding = { severity: "must", file: "app.sh", line: 3, problem: "上限を超えても通る", suggestion: "確かめる" };
export const should: Finding = { ...must, severity: "should", problem: "名前が分かりにくい" };

/** Claude の 1 回の起動: 作業（シェル）と、返す結果 */
export interface Step { run?: string; out: Record<string, unknown> }
export const analysis: Step = { out: { blockers: [] } };
export const work = (run: string, summary = "s", blockers: unknown[] = []): Step => ({ run, out: { summary, blockers } });
export const review = (findings: Finding[] = [], blockers: unknown[] = []): Step => ({ out: { summary: "レビュー", findings, blockers } });

export let github: FakeGitHub;
let repos = 0;
/** describe の中で呼ぶ。偽の GitHub を起動し、終わったらコンテナと一緒に片付ける */
export function setUp() {
  before(async () => { github = await startFakeGitHub(); });
  after(() => github.close());
  after(cleanUp);
}

/** テストは t/ の、lint は lint/ のファイルをすべて実行する */
export const all = (dir: string) => `for f in ${dir}/*.sh; do sh $f || exit 1; done`;
export function scenario(steps: Step[], { stack = {}, files = {}, commandTimeoutMs = 60_000, timeoutMs = 60_000 }: { stack?: Record<string, unknown>; files?: Record<string, string>; commandTimeoutMs?: number; timeoutMs?: number } = {}) {
  const p = prepareAnalysis(ok([]), { stack: { test: all("t"), setup: [], ...stack }, commandTimeoutMs, timeoutMs });
  sh("mkdir", ["-p", join(p.workdir, "t"), join(p.workdir, "lint")]);
  for (const [path, text] of Object.entries({ "t/base.sh": "true", "lint/base.sh": "true", ...files })) writeFileSync(join(p.workdir, path), text);
  commitAll(p.workdir);
  p.req.git.baseSha = sh("git", ["rev-parse", "HEAD"], p.workdir);
  const repo = `r${++repos}`;
  p.req.github = { owner: "o", repo, apiBase: github.apiBase };
  const origin = join(p.root, "origin.git");
  sh("git", ["init", "-q", "--bare", origin]);
  sh("git", ["remote", "add", "origin", origin], p.workdir);
  sh("git", ["push", "-q", "origin", "HEAD"], p.workdir);
  caches.push(cacheVolume(inspectClone(p.workdir), "s"));
  const count = () => Number(existsSync(join(p.workdir, "fake-n")) ? readFileSync(join(p.workdir, "fake-n"), "utf8") : 0);
  let done = 0;
  /** 次の run の台本。前のファイルは消さない（Docker Desktop では、消した直後に同じ名前で作ると失敗することがある） */
  const script = (more: Step[]) => {
    done = count();
    more.forEach(({ run = "", out }, i) => {
      const n = done + i + 1;
      writeFileSync(join(p.workdir, `fake-${n}.out`), JSON.stringify({ is_error: false, structured_output: out }));
      writeFileSync(join(p.workdir, `fake-${n}.sh`), `cd /work\n${run}\ncat /work/fake-${n}.out\n`);
    });
  };
  script(steps);
  return {
    ...p, script, origin, repo,
    pulls: () => github.pulls(repo),
    remoteHead: () => sh("git", ["rev-parse", p.req.git.branch], origin),
    head: () => sh("git", ["rev-parse", "HEAD"], p.workdir),
    /** 実行し、終了コードを確かめる。違えば、理由も表示する */
    go: async (exit: number, over: Partial<RunRequest> = {}) => {
      const code = await p.run(undefined, over);
      assert.equal(code, exit, `終了コード ${code}: ${JSON.stringify(p.status().error)}`);
    },
    /** 以下の n は、最後の台本の何回目の起動か */
    calls: () => count() - done,
    input: (n: number) => JSON.parse(p.got(`input-${done + n}`)),
    arg: (n: number, name: string) => { const a = p.got(`args-${done + n}`).split("\0"); return a[a.indexOf(name) + 1]; },
    log: () => sh("git", ["log", "--reverse", "--format=%s|%(trailers:key=Snpa-Loop,valueonly,separator=%x2C)", `${p.req.git.baseSha}..HEAD`], p.workdir).split("\n").filter(Boolean),
    list: () => parseEventsJsonl(p.events()).events,
    clean: () => {
      assert.equal(sh("git", ["status", "--porcelain"], p.workdir), "");
      assert.deepEqual(ids(p.key, "ps"), []);
    },
  };
}
export const write = (path: string, text: string) => `echo '${text}' > ${path}`;
