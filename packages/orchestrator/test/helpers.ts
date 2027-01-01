import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { OrchestratorEvent, RunRequest, parseEventsJsonl, readReceipts, readStops, writeReply, type Stop } from "@snpa/common";
import { Config } from "../src/orchestrator/config.js";
import { GitOps } from "../src/orchestrator/git.js";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import { ProcessRunner } from "../src/orchestrator/runner.js";
import { loadState, saveState } from "../src/orchestrator/state.js";
import { FakeProposer, FakeTracker } from "./fakes.js";

/* e2e の共通処理（実 git・実プロセス・偽 sandbox） */

const here = dirname(fileURLToPath(import.meta.url));
/** snpa の入口。SNPA_CLI に絶対パスを指定すると、配布物などに替えられる */
export const SNPA = process.env.SNPA_CLI ?? resolve(here, "../../cli/bin/snpa.mjs");
/** 起動のたびに TS を変換すると遅いので、偽 sandbox は先に 1 ファイルにまとめる。esbuild は packages/cli のものを使う */
function bundleFakeSandbox(): string {
  const { buildSync } = createRequire(resolve(here, "../../cli/package.json"))("esbuild") as { buildSync(options: object): unknown };
  const dir = mkdtempSync(join(tmpdir(), "fake-sandbox-"));
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
  const outfile = join(dir, "fake-sandbox.mjs");
  buildSync({ entryPoints: [resolve(here, "../scripts/fake-sandbox.ts")], outfile, bundle: true, platform: "node", format: "esm", target: "node22", logLevel: "warning" });
  return outfile;
}
/** 偽 sandbox の起動コマンド。tsx コマンドは、混んでいて SIGTERM への応答が遅れた子を SIGKILL するので、本物の CLI と同じく間に挟まない */
export const FAKE_CLI = [process.execPath, bundleFakeSandbox()];
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const sh = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8" }).trim();

/** syncBranch を指定した回数だけ失敗させたり、push の前後で止めたりできる GitOps */
export class FlakyGit extends GitOps {
  private left = 0;
  private only = "";
  failSync(count: number, only = "") {
    this.left = count;
    this.only = only;
  }
  /** push の前または後で止まったままにする（そこで落ちた想定） */
  hangPush: "before" | "after" | null = null;
  hung = false;
  private hang() {
    this.hung = true;
    return new Promise<never>(() => {});
  }
  /** push を残りの回数だけ失敗させる */
  failPush = 0;
  override async push(workdir: string, branch: string, timeoutMs?: number) {
    if (this.failPush > 0) {
      this.failPush--;
      throw new Error("push failed");
    }
    if (this.hangPush === "before") return this.hang();
    await super.push(workdir, branch, timeoutMs);
    if (this.hangPush === "after") return this.hang();
  }
  override async syncBranch(workdir: string, branch: string) {
    if (this.left > 0 && branch.includes(this.only)) {
      this.left--;
      throw new Error("syncBranch failed");
    }
    return super.syncBranch(workdir, branch);
  }
}

/** over は設定の上書き。sandbox は、書いた項目だけを変える */
export function setup({ sandbox, ...over }: Record<string, unknown> & { sandbox?: Record<string, unknown> } = {}, opts: { now?: () => Date; repo?: Record<string, unknown> } = {}) {
  const root = mkdtempSync(join(tmpdir(), "orch-"));
  const remote = join(root, "remote.git");
  sh(root, "init", "--bare", "-b", "main", remote);
  const seed = join(root, "seed");
  sh(root, "clone", remote, seed);
  execFileSync("mkdir", ["-p", join(seed, "docs/spec")]);
  writeFileSync(join(seed, "docs/spec/x.md"), "# 仕様\n\nページングを実装する。\n");
  sh(seed, "add", ".");
  sh(seed, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "init");
  sh(seed, "push", "origin", "HEAD:main");

  const config = Config.parse({
    repo: { owner: "o", name: "r", cloneUrl: remote, ...opts.repo },
    runsRoot: join(root, "runs"),
    sandbox: { cli: FAKE_CLI, stallTimeoutMs: 120_000, killGraceMs: 500, monitorIntervalMs: 50, ...sandbox },
    defaultStack: "node",
    retryBackoffMs: 10,
    maxRetries: 1,
    ...over,
  });
  const tracker = new FakeTracker(opts.now);
  const proposer = new FakeProposer();
  const git = new FlakyGit(config.git);
  const runner = new ProcessRunner({ ...config.sandbox, git: config.git });
  const make = () => new Orchestrator({ config, tracker, proposer, git, runner, now: opts.now });
  const remoteFile = (ref: string, path: string) => execFileSync("git", ["--git-dir", remote, "show", `${ref}:${path}`], { encoding: "utf8" });
  const remoteLog = (ref: string) => execFileSync("git", ["--git-dir", remote, "log", "--format=%B", ref], { encoding: "utf8" });
  return { root, config, tracker, proposer, git, runner, orch: make(), make, remoteFile, remoteLog };
}

/** 静かになるまで tick を回す。回答案は tick の外で作るので、作り終わるのも待つ */
export async function settle(orch: Orchestrator, timeoutMs = 80_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const n = await orch.tick();
    if (n === 0 && orch.runningCount === 0 && orch.pendingRetries === 0 && orch.pendingDrafts === 0) return;
    if (Date.now() > deadline) throw new Error("settle timeout");
    if (n === 0) await sleep(40);
  }
}

export const body = "spec: docs/spec/x.md\n";
export const T = { timeout: 90_000 };
export type Setup = ReturnType<typeof setup>;

/** 再試行だけを遅らせる（時刻を進めるまで起動しない）ための時計 */
export const clock = () => {
  const c = { ms: Date.now(), now: () => new Date(c.ms) };
  return c;
};

export const dirOf = (s: Setup, n: number) => join(s.config.runsRoot, `issue-${n}`);
export const stateOf = (s: Setup, n: number) => loadState(s.config.runsRoot, `issue-${n}`)!;
export const requestOf = (s: Setup, n: number) => RunRequest.parse(JSON.parse(readFileSync(join(dirOf(s, n), "out", "request.json"), "utf8")));
/** state.json をそのまま読む。スキーマを通さないので、書かれている項目がそのまま分かる */
export const stateJson = (s: Setup, n: number): Record<string, any> => JSON.parse(readFileSync(join(dirOf(s, n), "state.json"), "utf8"));
/** 完了の記録。残っている用事は、Draft を外す PR の番号（ready）と、投稿するコメントの本文（comment） */
export const completionOf = (s: Setup, n: number) => stateJson(s, n).completion as { id: string; since?: string; ready?: number; comment?: string } | undefined;
/** 偽の sandbox と Claude の挙動は題名で決まる。題名は着手したときのもので固定されるので、途中で変えるときは state も書き換える */
export function switchScenario(s: Setup, n: number, title: string): void {
  s.tracker.issues.get(String(n))!.title = title;
  let state;
  try {
    state = loadState(s.config.runsRoot, `issue-${n}`);
  } catch {
    return; // 読めない state を扱うテスト。人が直した後の着手で、題名も読み直される
  }
  if (state) saveState(s.config.runsRoot, { ...state, issueTitle: title });
}
/** sandbox を起動した回数 */
export const attemptsOf = (s: Setup, n: number) =>
  parseEventsJsonl(readFileSync(join(dirOf(s, n), "out", "events.jsonl"), "utf8")).events.filter((e) => e.type === "run_started").length;
export const eventsOf = (s: Setup, n: number) =>
  readFileSync(join(dirOf(s, n), "orchestrator-events.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => OrchestratorEvent.parse(JSON.parse(l)));

/** 最後の停止の内容 */
export function lastStop(s: Setup, n: number): Stop {
  const e = readStops(dirOf(s, n)).at(-1);
  if (!e?.stop.ok) throw new Error(`no readable stop for issue-${n}`);
  return e.stop.value;
}
/** 停止ごとの解決の理由（未解決なら null） */
export const closings = (s: Setup, n: number) => readStops(dirOf(s, n)).map((e) => (e.closed ? (e.closed.ok ? e.closed.value.reason : "broken") : null));
export const receiptOf = (s: Setup, n: number, replyId: string) => {
  const r = readReceipts(dirOf(s, n)).find((x) => x.replyId === replyId)?.receipt;
  return r?.ok ? r.value : null;
};
/** 人が回答を書く。省略時は、最後の停止の全ブロッカーに答えて resume する */
export function reply(s: Setup, n: number, over: Partial<Parameters<typeof writeReply>[1]> = {}): string {
  const stop = lastStop(s, n);
  return writeReply(dirOf(s, n), {
    runId: `issue-${n}`,
    createdAt: new Date().toISOString(),
    stopId: stop.stopId,
    action: "resume",
    answers: over.action === "abort" ? [] : stop.blockers.map((b) => ({ blockerId: b.id, answer: "最大50、既定10" })),
    repliedBy: "kaz29",
    ...over,
  }).replyId;
}
