import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Config } from "../src/orchestrator/config.js";
import { GitOps } from "../src/orchestrator/git.js";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import { ProcessRunner } from "../src/orchestrator/runner.js";
import { loadState, saveState } from "../src/orchestrator/state.js";
import { OrchestratorEvent, RunRequest } from "@agent-sandbox/common";
import { FakeProposer, FakeTracker } from "./fakes.js";

const here = dirname(fileURLToPath(import.meta.url));
const TSX = resolve(here, "../node_modules/.bin/tsx");
const FAKE = resolve(here, "../scripts/fake-sandbox.ts");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sh = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8" }).trim();

/** 指定した回数だけ syncBranch を失敗させられる GitOps */
class FlakyGit extends GitOps {
  private left = 0;
  private only = "";
  failSync(count: number, only = "") {
    this.left = count;
    this.only = only;
  }
  override async syncBranch(workdir: string, branch: string) {
    if (this.left > 0 && branch.includes(this.only)) {
      this.left--;
      throw new Error("syncBranch failed");
    }
    return super.syncBranch(workdir, branch);
  }
}

function setup(over: Record<string, unknown> = {}, opts: { now?: () => Date; repo?: Record<string, unknown> } = {}) {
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
    sandbox: { command: [TSX, FAKE, "{request}"], stallTimeoutMs: 120_000, killGraceMs: 500, monitorIntervalMs: 50 },
    defaultStack: "node",
    retryBackoffMs: 10,
    maxRetries: 1,
    approvers: ["kaz29"],
    ...over,
  });
  const tracker = new FakeTracker();
  const proposer = new FakeProposer();
  const git = new FlakyGit(config.git);
  const make = () => new Orchestrator({ config, tracker, proposer, git, runner: new ProcessRunner(config.sandbox), now: opts.now });
  const remoteFile = (ref: string, path: string) => execFileSync("git", ["--git-dir", remote, "show", `${ref}:${path}`], { encoding: "utf8" });
  const remoteLog = (ref: string) => execFileSync("git", ["--git-dir", remote, "log", "--format=%B", ref], { encoding: "utf8" });
  return { root, config, tracker, proposer, git, orch: make(), make, remoteFile, remoteLog };
}

/** 静かになるまで tick を回す */
async function settle(orch: Orchestrator, timeoutMs = 40_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const n = await orch.tick();
    if (n === 0 && orch.runningCount === 0 && orch.pendingRetries === 0) return;
    if (Date.now() > deadline) throw new Error("settle timeout");
    if (n === 0) await sleep(40);
  }
}

const body = "spec: docs/spec/x.md\n";
const T = { timeout: 90_000 };

describe("orchestrator e2e（実git・実プロセス・偽sandbox）", () => {
  it("正常系: ready → 実行 → PR完了で ai:review", T, async () => {
    const s = setup();
    s.tracker.add({ number: 1, title: "[ok] 検索", body, labels: ["ai:ready"] });
    await settle(s.orch);
    assert.deepEqual(s.tracker.labelsOf("1"), ["ai:review"]);
    assert.match(s.tracker.lastComment("1")!.body, /https:\/\/example\.test\/pull\/1/);
    assert.match(s.remoteFile("ai/issue-1", "impl/1.txt"), /implemented issue 1/); // 作業ブランチにコミットが積まれる
    // main は汚れない
    assert.throws(() => s.remoteFile("main", "impl/1.txt"));
  });

  it("repo.baseBranch が main 以外なら、そのブランチから作業ブランチを作り request.json に渡す（K1）", T, async () => {
    const s = setup({}, { repo: { baseBranch: "develop" } });
    // develop にだけあるコミットを積み、main と区別できるようにする
    const seed = join(s.root, "seed");
    writeFileSync(join(seed, "develop-only.txt"), "develop\n");
    sh(seed, "add", ".");
    sh(seed, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "develop only");
    sh(seed, "push", "origin", "HEAD:develop");
    const developSha = sh(seed, "rev-parse", "HEAD");

    s.tracker.add({ number: 14, title: "[ok]", body, labels: ["ai:ready"] });
    await settle(s.orch);
    assert.deepEqual(s.tracker.labelsOf("14"), ["ai:review"]);
    const req = JSON.parse(readFileSync(join(s.config.runsRoot, "issue-14", "out", "request.json"), "utf8"));
    assert.equal(req.git.baseBranch, "develop");
    assert.equal(req.git.baseSha, developSha);
    assert.equal(s.remoteFile("ai/issue-14", "develop-only.txt"), "develop\n");
    assert.throws(() => s.remoteFile("main", "develop-only.txt"));
  });

  it("ループ上限超過: ai:loop-exceeded と要約コメント", T, async () => {
    const s = setup();
    s.tracker.add({ number: 2, title: "[loop]", body, labels: ["ai:ready"] });
    await settle(s.orch);
    assert.deepEqual(s.tracker.labelsOf("2"), ["ai:loop-exceeded"]);
    assert.match(s.tracker.lastComment("2")!.body, /上限（5回）/);
    assert.match(s.tracker.lastComment("2")!.body, /指摘が解消しない/);
  });

  const requestOf = (s: ReturnType<typeof setup>, n: number) =>
    RunRequest.parse(JSON.parse(readFileSync(join(s.config.runsRoot, `issue-${n}`, "out", "request.json"), "utf8")));

  it("ready の付け直しは、ループを最初から数え直して再開する（#3）", T, async () => {
    const s = setup();
    s.tracker.add({ number: 60, title: "[loop]", body, labels: ["ai:ready"] });
    await settle(s.orch);
    assert.equal(requestOf(s, 60).mode, "new");
    assert.equal(requestOf(s, 60).loopStart, 0);
    s.tracker.issues.get("60")!.title = "[ok]";
    s.tracker.humanLabels("60", "ai:ready", "kaz29");
    await settle(s.orch);
    assert.deepEqual(s.tracker.labelsOf("60"), ["ai:review"]);
    assert.equal(requestOf(s, 60).mode, "resume");
    assert.equal(requestOf(s, 60).loopStart, 0);
  });

  it("ブロッカー解消後の再開は、ループ番号を引き継ぐ（#3）", T, async () => {
    const s = setup();
    s.tracker.add({ number: 61, title: "[loop_blocked]", body, labels: ["ai:ready"] });
    await settle(s.orch);
    s.tracker.humanLabels("61", "ai:approved", "kaz29");
    await settle(s.orch);
    assert.deepEqual(s.tracker.labelsOf("61"), ["ai:review"]);
    assert.equal(requestOf(s, 61).loopStart, 3);
  });

  it("自動再試行は、続けて落ちてもループ番号を引き継ぐ（#3）", T, async () => {
    const s = setup({ maxRetries: 2 });
    s.tracker.add({ number: 62, title: "[loop_crash]", body, labels: ["ai:ready"] });
    await settle(s.orch);
    assert.deepEqual(s.tracker.labelsOf("62"), ["ai:review"]);
    assert.equal(readFileSync(join(s.config.runsRoot, "issue-62", "out", "attempt.txt"), "utf8"), "3");
    assert.equal(requestOf(s, 62).loopStart, 3);
  });

  it("途中で maxLoops を下げても、loopStart は上限を超えない（#3）", T, async () => {
    const s = setup();
    s.tracker.add({ number: 63, title: "[loop_blocked]", body, labels: ["ai:ready"] });
    await settle(s.orch);
    s.config.maxLoops = 2;
    s.tracker.humanLabels("63", "ai:approved", "kaz29");
    await settle(s.orch);
    assert.deepEqual(s.tracker.labelsOf("63"), ["ai:review"]);
    assert.equal(requestOf(s, 63).loopStart, 2);
  });

  it("仕切り直しの保存後、起動前に落ちても、古いループ番号を引き継がない（#3）", T, async () => {
    const s = setup();
    s.tracker.add({ number: 64, title: "[loop]", body, labels: ["ai:ready"] });
    await settle(s.orch);
    s.tracker.issues.get("64")!.title = "[ok]";
    s.tracker.humanLabels("64", "ai:ready", "kaz29");
    // ラベル変更で止まったまま落ちた想定（以後この orch は使わない）
    const setLabels = s.tracker.setLabels;
    s.tracker.setLabels = () => new Promise(() => {});
    void s.orch.tick();
    while (loadState(s.config.runsRoot, "issue-64")!.status !== "running") await sleep(20);
    s.tracker.setLabels = setLabels;

    s.tracker.issues.get("64")!.labels = ["ai:running"];
    const orch2 = s.make();
    orch2.recover();
    await settle(orch2);
    assert.deepEqual(s.tracker.labelsOf("64"), ["ai:review"]);
    assert.equal(requestOf(s, 64).loopStart, 0);
  });

  it("ブロッカー: 提案→権限なし承認は却下→人が編集して承認→仕様コミット→再開→完了", T, async () => {
    const s = setup();
    s.tracker.add({ number: 3, title: "[blocked] paging", body, labels: ["ai:ready"] });
    await settle(s.orch);

    // 提案が投稿され、承認待ちで止まる
    assert.deepEqual(s.tracker.labelsOf("3"), ["ai:blocked"]);
    assert.match(s.tracker.lastComment("3")!.body, /### blocker:b1/);
    assert.match(s.tracker.lastComment("3")!.body, /最大100、既定20（AI案）/);
    await settle(s.orch);
    assert.equal(s.proposer.calls, 1, "承認が無い間は再提案しない");

    // 人が回答を編集。権限のない人の承認は却下される
    s.tracker.humanEditsLastComment("3", (b) => b.replace("最大100、既定20（AI案）", "最大50、既定10"));
    const proposalId = s.tracker.lastComment("3")!.id;
    s.tracker.humanLabels("3", "ai:approved", "mallory");
    await settle(s.orch);
    assert.ok(!s.tracker.labelsOf("3").includes("ai:approved"));
    assert.ok(s.tracker.labelsOf("3").includes("ai:blocked"));
    assert.match(s.tracker.lastComment("3")!.body, /承認権限がありません/);

    // 承認権限のある人が承認 → 仕様に反映されて再開・完了
    s.tracker.humanLabels("3", "ai:approved", "kaz29");
    await settle(s.orch);
    assert.deepEqual(s.tracker.labelsOf("3"), ["ai:review"]);
    assert.match(s.remoteFile("ai/issue-3", "docs/spec/x.md"), /最大50、既定10/);
    const log = s.remoteLog("ai/issue-3");
    assert.match(log, /docs\(spec\): resolve blockers for issue #3/);
    assert.match(log, /Approved-by: kaz29/);
    assert.match(s.remoteFile("ai/issue-3", "impl/3.txt"), /implemented issue 3/);
    assert.notEqual(proposalId, "");

    // オーケストレーターイベントが契約どおりに記録されている
    const lines = readFileSync(join(s.config.runsRoot, "issue-3", "orchestrator-events.jsonl"), "utf8").split("\n").filter(Boolean);
    const types = lines.map((l) => OrchestratorEvent.parse(JSON.parse(l)).type);
    assert.deepEqual(types, ["branch_created", "proposal_posted", "proposal_approved", "resumed"]);
  });

  it("空の回答では承認できない", T, async () => {
    const s = setup();
    s.tracker.add({ number: 4, title: "[blocked]", body, labels: ["ai:ready"] });
    await settle(s.orch);
    s.tracker.humanEditsLastComment("4", (b) => b.replace("最大100、既定20（AI案）", ""));
    s.tracker.humanLabels("4", "ai:approved", "kaz29");
    await settle(s.orch);
    assert.match(s.tracker.lastComment("4")!.body, /回答が空/);
    assert.ok(s.tracker.labelsOf("4").includes("ai:blocked"));
  });

  it("一時的失敗は再試行して成功する", T, async () => {
    const s = setup();
    s.tracker.add({ number: 5, title: "[flaky]", body, labels: ["ai:ready"] });
    await settle(s.orch);
    assert.deepEqual(s.tracker.labelsOf("5"), ["ai:review"]);
    assert.equal(readFileSync(join(s.config.runsRoot, "issue-5", "out", "attempt.txt"), "utf8"), "2");
  });

  it("再試行可否が不明な失敗（最終状態を書かずに終了）は再試行する（K4）", T, async () => {
    const s = setup();
    s.tracker.add({ number: 50, title: "[crash]", body, labels: ["ai:ready"] });
    await settle(s.orch);
    assert.deepEqual(s.tracker.labelsOf("50"), ["ai:review"]);
    assert.equal(readFileSync(join(s.config.runsRoot, "issue-50", "out", "attempt.txt"), "utf8"), "2");
  });

  it("終了コード 10 でも retryable: false なら再試行しない（K4）", T, async () => {
    const s = setup();
    s.tracker.add({ number: 51, title: "[fatal10]", body, labels: ["ai:ready"] });
    await settle(s.orch);
    assert.deepEqual(s.tracker.labelsOf("51"), ["ai:failed"]);
    assert.equal(readFileSync(join(s.config.runsRoot, "issue-51", "out", "attempt.txt"), "utf8"), "1");
  });

  it("無応答は強制終了され、再試行上限で ai:failed", T, async () => {
    const s = setup({
      maxRetries: 0,
      sandbox: { command: [TSX, FAKE, "{request}"], stallTimeoutMs: 1_500, killGraceMs: 300, monitorIntervalMs: 50 },
    });
    s.tracker.add({ number: 6, title: "[stall]", body, labels: ["ai:ready"] });
    await settle(s.orch);
    assert.deepEqual(s.tracker.labelsOf("6"), ["ai:failed"]);
    assert.match(s.tracker.lastComment("6")!.body, /無応答/);
  });

  it("依存issueが未完了なら着手せず、閉じたら着手する", T, async () => {
    const s = setup();
    s.tracker.add({ number: 8, title: "dep" });
    s.tracker.add({ number: 7, title: "[ok]", body: body + "blocked by #8\n", labels: ["ai:ready"] });
    await settle(s.orch);
    assert.deepEqual(s.tracker.labelsOf("7"), ["ai:ready"]);
    s.tracker.issues.get("8")!.state = "closed";
    await settle(s.orch);
    assert.deepEqual(s.tracker.labelsOf("7"), ["ai:review"]);
  });

  it("spec指定が無いissueは needs-human に回す", T, async () => {
    const s = setup();
    s.tracker.add({ number: 9, title: "[ok]", body: "説明だけ", labels: ["ai:ready"] });
    await settle(s.orch);
    assert.deepEqual(s.tracker.labelsOf("9"), ["ai:needs-human"]);
    assert.match(s.tracker.lastComment("9")!.body, /spec:/);
  });

  it("spec がリポジトリの外を指す issue は needs-human に回し、外のファイルに触れない（K9）", T, async () => {
    const s = setup();
    const secret = join(s.root, "secret.txt");
    writeFileSync(secret, "TOP SECRET\n");
    s.tracker.add({ number: 20, title: "[blocked]", body: "spec: ../../../secret.txt\n", labels: ["ai:ready"] });
    s.tracker.add({ number: 21, title: "[blocked]", body: "spec: .git/config\n", labels: ["ai:ready"] });
    await settle(s.orch);
    for (const id of ["20", "21"]) {
      assert.deepEqual(s.tracker.labelsOf(id), ["ai:needs-human"]);
      assert.match(s.tracker.lastComment(id)!.body, /相対パス/);
    }
    assert.equal(s.proposer.calls, 0);
    assert.equal(readFileSync(secret, "utf8"), "TOP SECRET\n");
  });

  it("spec がシンボリックリンク経由で外を指す場合は、読まずに needs-human に回す（K9）", T, async () => {
    const s = setup();
    const secret = join(s.root, "secret.txt");
    writeFileSync(secret, "TOP SECRET\n");
    // リポジトリに外を指すシンボリックリンクを置く（sandbox 側がコミットしうる）
    const remote = s.config.repo.cloneUrl;
    const w = join(s.root, "evil");
    sh(s.root, "clone", remote, w);
    symlinkSync(secret, join(w, "docs/spec/link.md"));
    sh(w, "add", ".");
    sh(w, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "link");
    sh(w, "push", "origin", "HEAD:main");

    s.tracker.add({ number: 22, title: "[blocked]", body: "spec: docs/spec/link.md\n", labels: ["ai:ready"] });
    await settle(s.orch);
    assert.deepEqual(s.tracker.labelsOf("22"), ["ai:needs-human"]);
    assert.equal(s.proposer.calls, 0, "外のファイルを提案 AI に渡さない");
    for (const c of s.tracker.comments.get("22") ?? []) assert.doesNotMatch(c.body, /TOP SECRET/);
    assert.equal(readFileSync(secret, "utf8"), "TOP SECRET\n");
  });

  it("同時実行数の上限を守る", T, async () => {
    const s = setup({ concurrency: 1 });
    for (const n of [11, 12, 13]) s.tracker.add({ number: n, title: "[ok]", body, labels: ["ai:ready"] });
    await s.orch.tick();
    assert.equal(s.orch.runningCount, 1);
    await settle(s.orch);
    for (const n of [11, 12, 13]) assert.deepEqual(s.tracker.labelsOf(String(n)), ["ai:review"]);
  });

  it("再起動復旧: 実行中に落ちても state.json から再開する", T, async () => {
    const s = setup();
    const issue = s.tracker.add({ number: 20, title: "[stall]", body, labels: ["ai:ready"] });
    await s.orch.tick(); // stall で起動
    while (!existsSync(join(s.config.runsRoot, "issue-20", "out", "status.json"))) await sleep(50);
    s.orch.shutdown(); // 落ちた想定（子プロセスを止める）
    while (s.orch.runningCount > 0) {
      await s.orch.tick();
      await sleep(40);
    }
    assert.deepEqual(s.tracker.labelsOf("20"), ["ai:running"]); // ラベルは running のまま残る

    issue.title = "[ok]"; // 原因が直った想定
    const orch2 = s.make(); // 新プロセス
    orch2.recover();
    await settle(orch2);
    assert.deepEqual(s.tracker.labelsOf("20"), ["ai:review"]);
  });

  /** needs-human になった run が、再起動しても動かず、ready の付け直しで再開することを確かめる */
  async function assertParkedUntilReady(s: ReturnType<typeof setup>, n: number) {
    const id = String(n);
    const state = () => loadState(s.config.runsRoot, `issue-${n}`)!;
    assert.deepEqual(s.tracker.labelsOf(id), ["ai:needs-human"]);
    assert.equal(state().status, "done");
    const comments = s.tracker.comments.get(id)!.length;

    const orch2 = s.make();
    orch2.recover();
    assert.equal(orch2.pendingRetries, 0, "再起動しても再開対象にならない");
    await settle(orch2);
    assert.deepEqual(s.tracker.labelsOf(id), ["ai:needs-human"]);
    assert.equal(s.tracker.comments.get(id)!.length, comments);

    s.tracker.issues.get(id)!.title = "[ok]"; // 人が対応した想定
    s.tracker.humanLabels(id, "ai:ready", "kaz29");
    await settle(orch2);
    assert.deepEqual(s.tracker.labelsOf(id), ["ai:review"]);
  }

  it("cancelled で needs-human にした run は再起動しても再開しない（K3）", T, async () => {
    const s = setup();
    s.tracker.add({ number: 30, title: "[cancelled]", body, labels: ["ai:ready"] });
    await settle(s.orch);
    assert.match(s.tracker.lastComment("30")!.body, /中断/);
    await assertParkedUntilReady(s, 30);
  });

  it("ブロッカーの内容が空で needs-human にした run は再起動しても再開しない（K3）", T, async () => {
    const s = setup();
    s.tracker.add({ number: 31, title: "[blocked_empty]", body, labels: ["ai:ready"] });
    await settle(s.orch);
    assert.match(s.tracker.lastComment("31")!.body, /ブロッカーの内容がありません/);
    await assertParkedUntilReady(s, 31);
  });

  it("提案の作成に失敗して needs-human にした run は再起動しても再開しない（K3）", T, async () => {
    const s = setup();
    s.proposer.propose = async () => {
      throw new Error("proposer down");
    };
    s.tracker.add({ number: 32, title: "[blocked]", body, labels: ["ai:ready"] });
    await settle(s.orch);
    assert.match(s.tracker.lastComment("32")!.body, /proposer down/);
    await assertParkedUntilReady(s, 32);
  });

  it("承認の反映後、起動に失敗して needs-human にした run は再起動しても再開しない（K3）", T, async () => {
    const s = setup();
    s.tracker.add({ number: 33, title: "[blocked]", body, labels: ["ai:ready"] });
    await settle(s.orch);
    s.tracker.failNext("setLabels", 1); // startRun のラベル変更（state は running で保存済み）
    s.tracker.humanLabels("33", "ai:approved", "kaz29");
    await settle(s.orch);
    assert.match(s.tracker.lastComment("33")!.body, /承認内容の反映に失敗/);
    assert.equal(loadState(s.config.runsRoot, "issue-33")!.resolutions.length, 1, "承認済みの回答は残る");
    await assertParkedUntilReady(s, 33);
  });

  it("needs-human のラベル変更に失敗しても state は done になり、再起動後に伝え直す（K3）", T, async () => {
    const s = setup();
    s.tracker.add({ number: 34, title: "[cancelled]", body, labels: ["ai:ready"] });
    await s.orch.tick();
    s.tracker.failNext("setLabels", 1);
    while (s.orch.runningCount > 0) {
      await s.orch.tick();
      await sleep(20);
    }
    assert.deepEqual(s.tracker.labelsOf("34"), ["ai:running"]); // 伝えられていない
    assert.equal(loadState(s.config.runsRoot, "issue-34")!.status, "done");

    const orch2 = s.make();
    orch2.recover();
    assert.equal(orch2.pendingRetries, 0);
    await settle(orch2);
    assert.match(s.tracker.lastComment("34")!.body, /中断/);
    await assertParkedUntilReady(s, 34);
  });

  it("state が running のまま残っていても、needs-human の issue は再開しない（K3）", T, async () => {
    const s = setup();
    s.tracker.add({ number: 35, title: "[cancelled]", body, labels: ["ai:ready"] });
    await settle(s.orch);
    const state = loadState(s.config.runsRoot, "issue-35")!;
    saveState(s.config.runsRoot, { ...state, status: "running" }); // 修正前の版が残した state の想定
    const orch2 = s.make();
    orch2.recover();
    await settle(orch2);
    await assertParkedUntilReady(s, 35);
  });

  /** flaky な issue を 1 回失敗させ、再試行待ちにする */
  async function untilRetryWait(s: ReturnType<typeof setup>, n: number) {
    await s.orch.tick();
    while (loadState(s.config.runsRoot, `issue-${n}`)!.status !== "retry_wait") {
      await sleep(20);
      await s.orch.tick();
    }
  }
  /** 再試行だけを遅らせる（時刻を進めるまで起動しない）ための時計 */
  const clock = () => {
    const c = { ms: Date.now(), now: () => new Date(c.ms) };
    return c;
  };

  for (const [name, fail] of [
    ["getIssue", (s) => s.tracker.failNext("getIssue", 1)],
    ["syncBranch", (s) => s.git.failSync(1)],
    ["ラベル変更", (s) => s.tracker.failNext("setLabels", 1)],
  ] as [string, (s: ReturnType<typeof setup>) => void][]) {
    it(`再試行の起動が一時的に失敗（${name}）したら、バックオフして再試行する（#9）`, T, async () => {
      const c = clock();
      const s = setup({ maxRetries: 2, retryBackoffMs: 1_000 }, { now: c.now });
      s.tracker.add({ number: 40, title: "[flaky]", body, labels: ["ai:ready"] });
      await untilRetryWait(s, 40);

      fail(s);
      c.ms += 1_000;
      await s.orch.tick();
      const st = loadState(s.config.runsRoot, "issue-40")!;
      assert.equal(st.status, "retry_wait");
      assert.equal(st.retries, 2, "起動の失敗も再試行に数える");
      assert.equal(Date.parse(st.retryAt!) - c.ms, 2_000, "retryBackoffMs × 2^(retries-1)");
      assert.equal(s.orch.pendingRetries, 1);

      c.ms += 1_999;
      await s.orch.tick();
      assert.equal(s.orch.runningCount, 0, "時刻が来るまで起動しない");
      c.ms += 1;
      await settle(s.orch);
      assert.deepEqual(s.tracker.labelsOf("40"), ["ai:review"]);
      assert.equal(readFileSync(join(s.config.runsRoot, "issue-40", "out", "attempt.txt"), "utf8"), "2", "二重に起動しない");
    });
  }

  it("再試行の起動失敗が上限に達したら needs-human に回す（#9）", T, async () => {
    const c = clock();
    const s = setup({}, { now: c.now });
    s.tracker.add({ number: 41, title: "[flaky]", body, labels: ["ai:ready"] });
    await untilRetryWait(s, 41); // retries = 1 = maxRetries
    s.git.failSync(1);
    c.ms += 10;
    await settle(s.orch);
    assert.match(s.tracker.lastComment("41")!.body, /再試行を起動できませんでした（再試行 1回後）: syncBranch failed/);
    await assertParkedUntilReady(s, 41);
  });

  it("recover した run の起動失敗も再試行し、上限で needs-human に回す（#9）", T, async () => {
    const s = setup();
    for (const n of [42, 43]) s.tracker.add({ number: n, title: "[cancelled]", body, labels: ["ai:ready"] });
    await settle(s.orch);
    for (const n of [42, 43]) {
      const st = loadState(s.config.runsRoot, `issue-${n}`)!;
      saveState(s.config.runsRoot, { ...st, status: "running" }); // 実行中に落ちた想定
      const issue = s.tracker.issues.get(String(n))!;
      issue.title = "[ok]";
      issue.labels = ["ai:running"];
    }
    s.git.failSync(2, "issue-42");
    const orch2 = s.make();
    orch2.recover();
    await settle(orch2);
    assert.deepEqual(s.tracker.labelsOf("43"), ["ai:review"], "他の run は進む");
    await assertParkedUntilReady(s, 42);
  });

  it("上限到達時の needs-human 自体が失敗しても、他の run を止めず、後で伝え直す（#9）", T, async () => {
    const c = clock();
    const s = setup({}, { now: c.now });
    // 再試行は待ちに入った順に処理される。同時に動かすと終わる順が決まらないので、44 が待ちに入ってから 45 を始める
    for (const n of [44, 45]) {
      s.tracker.add({ number: n, title: "[flaky]", body, labels: ["ai:ready"] });
      await untilRetryWait(s, n);
    }
    // 44 が先に処理される。起動もラベル変更も失敗させる
    s.git.failSync(1, "issue-44");
    s.tracker.failNext("setLabels", 1);
    c.ms += 10;
    await s.orch.tick();
    assert.equal(loadState(s.config.runsRoot, "issue-44")!.status, "done");
    assert.deepEqual(s.tracker.labelsOf("44"), ["ai:running"]); // まだ伝えられていない
    assert.equal(s.orch.runningCount, 1, "45 は起動している");
    await settle(s.orch);
    assert.deepEqual(s.tracker.labelsOf("45"), ["ai:review"]);
    await assertParkedUntilReady(s, 44);
  });

  it("事前点検の needs-human は、state が無くても壊れていても動く（K3）", T, async () => {
    const s = setup();
    mkdirSync(join(s.config.runsRoot, "issue-37"), { recursive: true });
    writeFileSync(join(s.config.runsRoot, "issue-37", "state.json"), "{ broken");
    for (const n of [36, 37]) s.tracker.add({ number: n, title: "[ok]", body: "説明だけ", labels: ["ai:ready"] });
    await settle(s.orch);
    for (const id of ["36", "37"]) {
      assert.deepEqual(s.tracker.labelsOf(id), ["ai:needs-human"]);
      assert.equal(s.tracker.comments.get(id)!.length, 1);
    }
  });

  /* ---------------- 壊れた state.json（#34） ---------------- */

  const statePath = (s: ReturnType<typeof setup>, n: number) => join(s.config.runsRoot, `issue-${n}`, "state.json");
  /** state.json を壊す。元の内容と壊した後の内容を返す */
  const corruptions: [string, (text: string) => string][] = [
    ["JSON の破損", (t) => t.slice(0, t.length / 2)],
    ["スキーマ不一致", (t) => JSON.stringify({ ...JSON.parse(t), status: "unknown_status" })],
  ];
  function breakState(s: ReturnType<typeof setup>, n: number, corrupt = corruptions[0]![1]) {
    const original = readFileSync(statePath(s, n), "utf8");
    const broken = corrupt(original);
    writeFileSync(statePath(s, n), broken);
    return { original, broken };
  }
  const commentCount = (s: ReturnType<typeof setup>, n: number) => s.tracker.comments.get(String(n))?.length ?? 0;
  /** 読めない state で needs-human になり、ファイルが上書きされず、修復して ready を付ければ resume することを確かめる */
  async function assertBrokenThenRepaired(s: ReturnType<typeof setup>, n: number, f: { original: string; broken: string }) {
    const id = String(n);
    assert.deepEqual(s.tracker.labelsOf(id), ["ai:needs-human"]);
    assert.ok(s.tracker.lastComment(id)!.body.includes(statePath(s, n)), "ファイルの場所を伝える");
    assert.equal(readFileSync(statePath(s, n), "utf8"), f.broken, "壊れたファイルを上書きしない");

    const comments = commentCount(s, n);
    const orch = s.make();
    orch.recover();
    await settle(orch);
    assert.equal(commentCount(s, n), comments, "再起動しても同じコメントを付けない");

    writeFileSync(statePath(s, n), f.original); // 人が修復した想定
    s.tracker.issues.get(id)!.title = "[ok]";
    s.tracker.humanLabels(id, "ai:ready", "kaz29");
    await settle(orch);
    assert.deepEqual(s.tracker.labelsOf(id), ["ai:review"]);
    const req = RunRequest.parse(JSON.parse(readFileSync(join(s.config.runsRoot, `issue-${n}`, "out", "request.json"), "utf8")));
    assert.equal(req.mode, "resume");
  }

  for (const [name, corrupt] of corruptions) {
    it(`起動時に読めない state があっても、他の run は復旧し、対象だけ needs-human に回す（#34: ${name}）`, T, async () => {
      const s = setup();
      for (const n of [50, 51]) s.tracker.add({ number: n, title: "[cancelled]", body, labels: ["ai:ready"] });
      await settle(s.orch);
      for (const n of [50, 51]) {
        saveState(s.config.runsRoot, { ...loadState(s.config.runsRoot, `issue-${n}`)!, status: "running" }); // 実行中に落ちた想定
        const issue = s.tracker.issues.get(String(n))!;
        issue.title = "[ok]";
        issue.labels = ["ai:running"];
      }
      const f = breakState(s, 50, corrupt);
      s.tracker.failNext("getIssue", 1); // 最初の確認に失敗しても、次の tick でやり直す
      const orch2 = s.make();
      orch2.recover();
      await orch2.tick();
      assert.deepEqual(s.tracker.labelsOf("50"), ["ai:running"]);
      await settle(orch2);
      assert.deepEqual(s.tracker.labelsOf("51"), ["ai:review"], "他の run は進む");
      await assertBrokenThenRepaired(s, 50, f);
    });

    it(`ready の issue の state が読めなければ、新規扱いにせず needs-human に回す（#34: ${name}）`, T, async () => {
      const s = setup();
      s.tracker.add({ number: 52, title: "[cancelled]", body, labels: ["ai:ready"] });
      await settle(s.orch);
      const f = breakState(s, 52, corrupt);
      const comments = commentCount(s, 52);
      s.tracker.humanLabels("52", "ai:ready", "kaz29");
      await settle(s.orch);
      assert.equal(commentCount(s, 52), comments + 1);
      await assertBrokenThenRepaired(s, 52, f);
    });
  }

  it("完了済み・閉じた issue の state が壊れていても、通知しない（#34）", T, async () => {
    const s = setup();
    for (const n of [53, 54]) s.tracker.add({ number: n, title: "[ok]", body, labels: ["ai:ready"] });
    await settle(s.orch);
    Object.assign(s.tracker.issues.get("54")!, { state: "closed", labels: ["ai:running"] });
    for (const n of [53, 54]) breakState(s, n);
    mkdirSync(join(s.config.runsRoot, "manual-run"));
    writeFileSync(join(s.config.runsRoot, "manual-run", "state.json"), "{ broken"); // issue を特定できない
    const orch2 = s.make();
    orch2.recover();
    await settle(orch2);
    assert.deepEqual(s.tracker.labelsOf("53"), ["ai:review"]);
    assert.deepEqual(s.tracker.labelsOf("54"), ["ai:running"]);
    for (const n of [53, 54]) assert.equal(commentCount(s, n), 1, "完了コメントだけ");
  });

  it("実行中に state が壊れたら、終了結果を添えて needs-human に回す（#34）", T, async () => {
    const s = setup();
    s.tracker.add({ number: 55, title: "[ok]", body, labels: ["ai:ready"] });
    await s.orch.tick();
    const f = breakState(s, 55);
    await settle(s.orch);
    assert.match(s.tracker.lastComment("55")!.body, /succeeded.*https:\/\/example\.test\/pull\/55/);
    await assertBrokenThenRepaired(s, 55, f);
  });

  it("再試行待ちの間に state が壊れたら、やり直し続けず needs-human に回す（#34）", T, async () => {
    const c = clock();
    const s = setup({}, { now: c.now });
    s.tracker.add({ number: 56, title: "[flaky]", body, labels: ["ai:ready"] });
    await untilRetryWait(s, 56);
    const f = breakState(s, 56);
    c.ms += 10;
    await s.orch.tick();
    assert.equal(s.orch.pendingRetries, 0);
    await assertBrokenThenRepaired(s, 56, f);
  });

  it("承認された issue の state が壊れていても、他の承認は続ける（#34）", T, async () => {
    const s = setup();
    for (const n of [57, 58]) s.tracker.add({ number: n, title: "[blocked]", body, labels: ["ai:ready"] });
    await settle(s.orch);
    const f = breakState(s, 57);
    for (const id of ["57", "58"]) s.tracker.humanLabels(id, "ai:approved", "kaz29");
    await settle(s.orch);
    assert.deepEqual(s.tracker.labelsOf("58"), ["ai:review"]);
    await assertBrokenThenRepaired(s, 57, f);
  });
});
