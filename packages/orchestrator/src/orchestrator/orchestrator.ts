import { existsSync, lstatSync, mkdirSync, readFileSync, appendFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { RunRequest, SCHEMA_VERSION, isRetryable, readStatus, stateFromExitCode, type Blocker, type Resolution, type RunState } from "@agent-sandbox/common";
import type { Config } from "./config.js";
import { OrchestratorEvents } from "./events.js";
import type { GitOps } from "./git.js";
import type { Issue, Logger, Proposer, Tracker } from "./ports.js";
import { parseAnswers, renderProposal, renderSpecAddendum } from "./proposal.js";
import { retireStatus, type RunExit, type RunHandle, type SandboxRunner } from "./runner.js";
import {
  RunStateFile,
  StateUnreadableError,
  listStates,
  loadState,
  outDir,
  saveState,
  workDir,
} from "./state.js";

export interface Deps {
  config: Config;
  tracker: Tracker;
  proposer: Proposer;
  git: GitOps;
  runner: SandboxRunner;
  log?: Logger;
  now?: () => Date;
}

const runIdFor = (issue: Pick<Issue, "number">) => `issue-${issue.number}`;
/** runId から issue の ID を求める（state を読めないとき用）。オーケストレーターの runId でなければ null。 */
const issueIdFrom = (runId: string) => /^issue-(\d+)$/.exec(runId)?.[1] ?? null;
const branchFor = (issue: Pick<Issue, "number">) => `ai/issue-${issue.number}`;

/** 本文中の `spec: <path>` 行から仕様ドキュメントのパスを取る */
export function parseSpecPath(body: string): string | null {
  return /^\s*spec:\s*(\S+)\s*$/im.exec(body)?.[1] ?? null;
}
/**
 * spec パスとして受け付けてよいかを字面だけで判定する。
 * 絶対パス・workDir の外（`..`）・`.git` 配下（git の設定やフックを書き換えられる）は拒否する。
 */
export function isSafeSpecPath(rel: string): boolean {
  if (!rel || rel.includes("\0") || isAbsolute(rel) || /^[a-zA-Z]:/.test(rel)) return false;
  const norm = relative("/w", resolve("/w", rel));
  if (!norm || norm === ".." || norm.startsWith(`..${sep}`) || isAbsolute(norm)) return false;
  return !norm.split(/[\\/]/).some((seg) => seg.toLowerCase() === ".git");
}

/**
 * workDir 配下の spec ファイルの絶対パスを返す。外を指す場合は null。
 * シンボリックリンク経由で外に出るものも、実在する一番深い祖先を realpath で解決して拒否する。
 */
export function resolveSpecFile(root: string, rel: string): string | null {
  if (!isSafeSpecPath(rel)) return null;
  const target = resolve(root, rel);
  // existsSync はリンク先を見るため、リンク切れのシンボリックリンクを「無い」と誤認して
  // 書き込み時に外へファイルを作られる。lstat でリンク自体の有無を見る。
  const present = (p: string) => lstatSync(p, { throwIfNoEntry: false }) !== undefined;
  let probe = target;
  while (!present(probe)) {
    const parent = dirname(probe);
    if (parent === probe) return null;
    probe = parent;
  }
  let realRoot: string, realProbe: string;
  try {
    realRoot = realpathSync(root);
    realProbe = realpathSync(probe); // リンク切れはここで失敗する → 拒否
  } catch {
    return null;
  }
  const r = relative(realRoot, realProbe);
  if (r === ".." || r.startsWith(`..${sep}`) || isAbsolute(r)) return null;
  if (r.split(sep).some((seg) => seg.toLowerCase() === ".git")) return null;
  return target;
}

/** 本文中の `blocked by #N` を列挙する */
export function parseDependencies(body: string): number[] {
  return [...body.matchAll(/blocked by #(\d+)/gi)].map((m) => Number(m[1]));
}

interface Running {
  handle: RunHandle;
  issue: Issue;
}

/**
 * ポーリング型オーケストレーター（Symphony 方式）。
 * 状態はトラッカーのラベルと runs/<runId>/state.json にのみ持ち、DBは使わない。
 */
export class Orchestrator {
  private readonly cfg: Config;
  private readonly running = new Map<string, Running>();
  private readonly finished: RunExit[] = [];
  /** runId → 再開してよい時刻(epoch ms) */
  private readonly retryQueue = new Map<string, number>();
  /** runId → トラッカーに伝えられていない needs-human（次の tick で伝え直す） */
  private readonly pendingEscalations = new Map<string, { issueId: string; message: string }>();
  /** 起動時に state.json を読めなかった run（次の tick で issue を確認して引き渡す） */
  private readonly unreadableRuns = new Map<string, StateUnreadableError>();
  private readonly events: OrchestratorEvents;
  private readonly log: Logger;
  private readonly now: () => Date;
  private actions = 0;

  constructor(private readonly d: Deps) {
    this.cfg = d.config;
    this.now = d.now ?? (() => new Date());
    this.log = d.log ?? (() => {});
    this.events = new OrchestratorEvents(this.cfg.runsRoot, this.now);
  }

  get runningCount(): number {
    return this.running.size;
  }
  get pendingRetries(): number {
    return this.retryQueue.size;
  }

  /** 再起動後の復旧: state.json から「実行中だったもの」「再試行待ち」を拾い直す。 */
  recover(): void {
    const { states, broken } = listStates(this.cfg.runsRoot);
    for (const { runId, error } of broken) {
      this.log("error", "state is unreadable; not recovering", { runId, error: error.message });
      if (issueIdFrom(runId)) this.unreadableRuns.set(runId, error);
    }
    for (const s of states) {
      if (s.status === "running") this.retryQueue.set(s.runId, 0); // プロセスは失われている → 即再開
      else if (s.status === "retry_wait") this.retryQueue.set(s.runId, s.retryAt ? Date.parse(s.retryAt) : 0);
      else if (s.status === "done" && s.pendingEscalation) this.pendingEscalations.set(s.runId, { issueId: s.issueId, message: s.pendingEscalation });
    }
    if (this.retryQueue.size) this.log("info", "recovered runs", { runs: [...this.retryQueue.keys()] });
  }

  /** 1回分のポーリング。何か処理したら件数を返す（0 なら静か）。 */
  async tick(): Promise<number> {
    this.actions = 0;
    await this.flushEscalations();
    await this.escalateUnreadableRuns();
    await this.drainFinished();
    await this.startDueRetries();
    await this.processApprovals();
    await this.dispatchReady();
    return this.actions;
  }

  /** 子プロセスを止める（再起動時は recover で再開される） */
  shutdown(): void {
    for (const r of this.running.values()) r.handle.cancel();
  }

  /* ---------------------------- dispatch ---------------------------- */

  private async dispatchReady(): Promise<void> {
    const L = this.cfg.labels;
    let capacity = this.cfg.concurrency - this.running.size;
    if (capacity <= 0) return;
    for (const issue of await this.d.tracker.listByLabel(L.ready)) {
      if (capacity <= 0) break;
      const runId = runIdFor(issue);
      if (this.running.has(runId) || this.retryQueue.has(runId)) continue;
      if (issue.labels.includes(L.blocked)) continue; // 承認待ちと取り違えない

      // 事前チェック（規則ベースの最小実装。AIによる点検は後続）
      const specPath = parseSpecPath(issue.body);
      const stack = issue.labels.find((l) => l.startsWith("stack:"))?.slice(6) ?? this.cfg.defaultStack;
      if (!specPath || !stack) {
        await this.escalate(issue, runId, `着手できません。本文に \`spec: <指示書のパス>\` の行と、\`stack:<名前>\` ラベル（または既定スタックの設定）が必要です。`);
        continue;
      }
      if (!isSafeSpecPath(specPath)) {
        await this.escalate(issue, runId, `着手できません。\`spec:\` にはリポジトリ内の相対パスを指定してください（絶対パス、\`..\` でリポジトリの外を指すもの、\`.git\` 配下は使えません）。`);
        continue;
      }
      let depOpen = false;
      for (const n of parseDependencies(issue.body)) {
        if ((await this.d.tracker.getIssue(String(n))).state === "open") depOpen = true;
      }
      if (depOpen) {
        this.log("info", "dependency still open; skipping", { issue: issue.number });
        continue;
      }

      const loaded = await this.loadStateOrEscalate(issue, runId);
      if (!loaded) continue;
      const existing = loaded.state;
      try {
        const branch = branchFor(issue);
        const baseSha = await this.d.git.prepareWorkspace({
          cloneUrl: this.cfg.repo.cloneUrl,
          workdir: workDir(this.cfg.runsRoot, runId),
          baseBranch: this.cfg.repo.baseBranch,
          branch,
        });
        if (existing) await this.d.git.syncBranch(workDir(this.cfg.runsRoot, runId), branch);
        const state: RunStateFile = existing
          ? { ...existing, specPath, stack, status: "running", retries: 0, round: 0 } // 人が再度 ready にした = 仕切り直し
          : RunStateFile.parse({
              runId, issueId: issue.id, issueNumber: issue.number, branch, baseSha, specPath, stack, status: "running",
            });
        if (!existing) this.events.emit(runId, { type: "branch_created", branch, baseSha });
        await this.startRun(issue, state, existing ? "restart" : "new");
        capacity--;
      } catch (e) {
        await this.escalate(issue, runId, `ワークスペースの準備に失敗しました: ${(e as Error).message}`);
      }
    }
  }

  /**
   * sandbox を起動する。
   * - new: 新規 / restart: 人の仕切り直し。どちらもループを最初から数える
   * - continue: 承認後の再開・自動再試行・再起動復旧。前回のループ番号を引き継ぐ
   */
  private async startRun(issue: Issue, state: RunStateFile, start: "new" | "restart" | "continue"): Promise<void> {
    const mode = start === "new" ? "new" : "resume";
    const out = outDir(this.cfg.runsRoot, state.runId);
    if (start === "continue") {
      // status.json は起動のたびに退避するので、あれば直前の attempt のもの。書かずに落ちたなら state の値のまま
      state.loopStart = Math.max(state.loopStart, readStatus(out)?.loop.current ?? 0);
    } else {
      // state の保存より先に退避する。保存後・起動前に落ちても、復旧時に古いループ番号を引き継がないため
      retireStatus(out);
      state.loopStart = 0;
    }
    const req = RunRequest.parse({
      schemaVersion: SCHEMA_VERSION,
      runId: state.runId,
      mode,
      issue: { id: issue.id, title: issue.title, url: issue.url },
      specPath: state.specPath,
      stack: state.stack,
      maxLoops: this.cfg.maxLoops,
      loopStart: Math.min(state.loopStart, this.cfg.maxLoops), // 途中で maxLoops を下げた場合
      outputDir: out,
      workdir: workDir(this.cfg.runsRoot, state.runId),
      git: { baseBranch: this.cfg.repo.baseBranch, branch: state.branch, baseSha: state.baseSha },
      resolutions: state.resolutions,
    });
    state.status = "running";
    state.pendingEscalation = undefined;
    this.pendingEscalations.delete(state.runId);
    this.unreadableRuns.delete(state.runId);
    saveState(this.cfg.runsRoot, state);
    await this.moveTo(issue.id, this.cfg.labels.running);
    const handle = this.d.runner.start(req);
    this.running.set(state.runId, { handle, issue });
    void handle.done.then((exit) => this.finished.push(exit));
    this.actions++;
    this.log("info", "run started", { runId: state.runId, mode });
  }

  /* ------------------------- 終了時の振り分け ------------------------- */

  private async drainFinished(): Promise<void> {
    while (this.finished.length) {
      const exit = this.finished.shift()!;
      const r = this.running.get(exit.runId);
      if (!r) continue;
      this.running.delete(exit.runId);
      this.actions++;
      if (exit.cancelledByUs) continue; // 再起動後に recover が拾う
      await this.handleExit(r.issue, exit);
    }
  }

  private async handleExit(issue: Issue, exit: RunExit): Promise<void> {
    const { tracker } = this.d;
    const L = this.cfg.labels;
    const status = readStatus(outDir(this.cfg.runsRoot, exit.runId));
    const code = exit.exitCode ?? -1;
    // status.json が最終状態を示していればそれを正とし、無ければ終了コードで判定する
    const kind: RunState = exit.stalled
      ? "failed"
      : status && status.state !== "running"
        ? status.state
        : stateFromExitCode(code);
    const result = `実行は終了しています（結果: ${kind}${status?.pr ? `、PR: ${status.pr.url}` : ""}）。`;
    const loaded = await this.loadStateOrEscalate(issue, exit.runId, result);
    if (!loaded) return;
    const { state } = loaded;
    if (!state) {
      await this.escalate(issue, exit.runId, `実行中に \`state.json\` が無くなりました。${result}`);
      return;
    }

    switch (kind) {
      case "succeeded": {
        state.status = "done";
        saveState(this.cfg.runsRoot, state);
        await this.moveTo(issue.id, L.review);
        await tracker.addComment(
          issue.id,
          status?.pr
            ? `実装が完了し、PRを作成しました。レビューをお願いします: ${status.pr.url}`
            : `実装が完了しました（PR URLが取得できていません。ブランチ \`${state.branch}\` を確認してください）。`,
        );
        break;
      }
      case "loop_exceeded": {
        state.status = "done";
        saveState(this.cfg.runsRoot, state);
        await this.moveTo(issue.id, L.loopExceeded);
        const rv = status?.lastReview;
        await tracker.addComment(
          issue.id,
          [
            `レビューループの上限（${this.cfg.maxLoops}回）に達しました。人の判断が必要です。`,
            rv ? `- 最後のレビュー: ${rv.verdict} / 未解消の指摘 ${rv.openFindings}件\n- 要約: ${rv.summary}` : "",
            `- ブランチ: \`${state.branch}\``,
            `続行する場合は内容を確認・修正のうえ \`${L.ready}\` ラベルを付け直してください。`,
          ]
            .filter(Boolean)
            .join("\n"),
        );
        break;
      }
      case "blocked": {
        await this.proposeBlockers(issue, state, status?.blockers ?? []);
        break;
      }
      case "cancelled": {
        await this.escalate(issue, state.runId, "実行が中断されました。");
        break;
      }
      default: {
        // failed
        const retryable = exit.stalled || isRetryable(code, status);
        if (!retryable || !this.scheduleRetry(state, "run failed")) {
          state.status = "done";
          saveState(this.cfg.runsRoot, state);
          await this.moveTo(issue.id, L.failed);
          const why = exit.stalled ? "無応答のため停止しました" : (status?.error?.message ?? `終了コード ${code}`);
          await tracker.addComment(issue.id, `実行に失敗しました（再試行 ${state.retries}回後）: ${why}\nログ: \`${join(outDir(this.cfg.runsRoot, state.runId), "cli.log")}\``);
        }
      }
    }
  }

  /** 次の再試行を予約する（retryBackoffMs × 2^(retries-1) 後）。上限に達していれば何もせず false を返す。 */
  private scheduleRetry(state: RunStateFile, reason: string): boolean {
    if (state.retries >= this.cfg.maxRetries) return false;
    state.retries++;
    const wait = this.cfg.retryBackoffMs * 2 ** (state.retries - 1);
    const at = this.now().getTime() + wait;
    state.status = "retry_wait";
    state.retryAt = new Date(at).toISOString();
    this.retryQueue.set(state.runId, at); // 保存に失敗しても見失わないよう先に積む
    saveState(this.cfg.runsRoot, state);
    this.log("warn", `${reason}; retry scheduled`, { runId: state.runId, retries: state.retries, wait });
    return true;
  }

  private async startDueRetries(): Promise<void> {
    for (const [runId, at] of [...this.retryQueue]) {
      if (this.running.size >= this.cfg.concurrency) return;
      if (at > this.now().getTime()) continue;
      // 1 件の失敗で他の run を止めない。キューから外すのは、起動・終了・引き渡しのいずれかが済んでから
      try {
        await this.startRetry(runId);
      } catch (e) {
        this.retryQueue.set(runId, this.now().getTime() + this.cfg.retryBackoffMs);
        this.log("error", "retry could not be processed; will try again", { runId, error: (e as Error).message });
      }
    }
  }

  private async startRetry(runId: string): Promise<void> {
    // キューに積むのは issue-<N> の run だけなので、issue は runId から分かる
    const loaded = await this.loadStateOrEscalate({ id: issueIdFrom(runId) ?? runId }, runId);
    if (!loaded) return;
    const { state } = loaded;
    if (!state) {
      this.retryQueue.delete(runId);
      return;
    }
    try {
      const issue = await this.d.tracker.getIssue(state.issueId);
      if (issue.labels.includes(this.cfg.labels.needsHuman)) {
        // 人の対応待ち（state の更新に失敗した場合など）。ready が付け直されるまで動かさない
        state.status = "done";
        saveState(this.cfg.runsRoot, state);
        this.retryQueue.delete(runId);
        this.log("info", "issue needs human; not resuming", { runId });
        return;
      }
      await this.d.git.syncBranch(workDir(this.cfg.runsRoot, runId), state.branch);
      await this.startRun(issue, state, "continue");
      this.retryQueue.delete(runId);
    } catch (e) {
      // 起動の失敗も 1 回の再試行として数える
      const error = (e as Error).message;
      this.log("error", "retry failed to start", { runId, error });
      if (this.scheduleRetry(state, "retry failed to start")) return;
      await this.escalate({ id: state.issueId }, runId, `再試行を起動できませんでした（再試行 ${state.retries}回後）: ${error}`);
    }
  }

  /* ----------------------- ブロッカー解消の提案 ----------------------- */

  private async proposeBlockers(issue: Issue, state: RunStateFile, blockers: Blocker[]): Promise<void> {
    const L = this.cfg.labels;
    const round = state.round + 1;
    if (!blockers.length) {
      await this.escalate(issue, state.runId, "sandbox が blocked を返しましたが、ブロッカーの内容がありません。");
      return;
    }
    if (round > this.cfg.maxProposalRounds) {
      this.events.emit(state.runId, { type: "proposal_round_limit", round });
      state.status = "done";
      saveState(this.cfg.runsRoot, state);
      await this.escalate(issue, state.runId, `ブロッカー解消の提案が${this.cfg.maxProposalRounds}回に達しました。直接ご対応ください。`);
      return;
    }
    const specFile = resolveSpecFile(workDir(this.cfg.runsRoot, state.runId), state.specPath);
    if (!specFile) {
      state.status = "done";
      saveState(this.cfg.runsRoot, state);
      await this.escalate(issue, state.runId, `\`spec:\` のパスがリポジトリの外（またはシンボリックリンク経由で外）を指しているため、仕様を読み込めません。`);
      return;
    }
    try {
      const specText = existsSync(specFile) ? readFileSync(specFile, "utf8") : null;
      const proposals = await this.d.proposer.propose({ issue, blockers, specText });
      const comment = await this.d.tracker.addComment(
        issue.id,
        renderProposal({ runId: state.runId, round, maxRounds: this.cfg.maxProposalRounds, approvedLabel: L.approved, blockers, proposals }),
      );
      state.round = round;
      state.blockers = blockers;
      state.proposalCommentId = comment.id;
      state.status = "awaiting_approval";
      saveState(this.cfg.runsRoot, state);
      await this.moveTo(issue.id, L.blocked);
      this.events.emit(state.runId, { type: "proposal_posted", blockerIds: blockers.map((b) => b.id), url: comment.url, round });
    } catch (e) {
      await this.escalate(issue, state.runId, `ブロッカー解消案の作成に失敗しました: ${(e as Error).message}`);
    }
  }

  /** 承認ラベルが付いた提案を検知し、仕様へ反映して sandbox を再開する */
  private async processApprovals(): Promise<void> {
    const L = this.cfg.labels;
    for (const issue of await this.d.tracker.listByLabel(L.blocked)) {
      if (!issue.labels.includes(L.approved)) continue;
      const runId = runIdFor(issue);
      const loaded = await this.loadStateOrEscalate(issue, runId);
      if (!loaded) continue;
      const { state } = loaded;
      if (!state || state.status !== "awaiting_approval" || !state.proposalCommentId) {
        this.log("warn", "approved label without awaiting state", { issue: issue.number });
        continue;
      }
      this.actions++;
      const actor = await this.d.tracker.getLabelActor(issue.id, L.approved);
      if (this.cfg.approvers.length && (!actor || !this.cfg.approvers.includes(actor))) {
        await this.d.tracker.setLabels(issue.id, { remove: [L.approved] });
        await this.d.tracker.addComment(issue.id, `\`${L.approved}\` を付けたユーザー（${actor ?? "不明"}）には承認権限がありません。承認ラベルを外しました。`);
        continue;
      }
      const comment = await this.d.tracker.getComment(issue.id, state.proposalCommentId);
      const answers = parseAnswers(comment.body);
      const missing = state.blockers.filter((b) => !answers.get(b.id));
      if (missing.length) {
        await this.d.tracker.setLabels(issue.id, { remove: [L.approved] });
        await this.d.tracker.addComment(issue.id, `回答が空のブロッカーがあります: ${missing.map((b) => b.id).join(", ")}。回答案を記入してから承認してください。`);
        continue;
      }

      const approvedBy = actor ?? "unknown";
      try {
        const wd = workDir(this.cfg.runsRoot, runId);
        await this.d.git.syncBranch(wd, state.branch); // 人が push した変更を取り込む
        const items = state.blockers.map((blocker) => ({ blocker, answer: answers.get(blocker.id)! }));
        const specFile = resolveSpecFile(wd, state.specPath);
        if (!specFile) throw new Error("`spec:` のパスがリポジトリの外を指しています");
        mkdirSync(dirname(specFile), { recursive: true });
        appendFileSync(specFile, renderSpecAddendum({ issueNumber: issue.number, approvedBy, items }));
        const sha = await this.d.git.commit(
          wd,
          `docs(spec): resolve blockers for issue #${issue.number}\n\nApproved-by: ${approvedBy}\nAI-Proposed: true`,
          [state.specPath],
        );
        await this.d.git.push(wd, state.branch);
        const resolutions: Resolution[] = items.map(({ blocker, answer }) => ({
          blockerId: blocker.id,
          answer,
          approvedBy,
          specCommit: sha.slice(0, 12),
        }));
        state.resolutions.push(...resolutions);
        this.events.emit(runId, { type: "proposal_approved", blockerIds: state.blockers.map((b) => b.id), approvedBy, url: comment.url });
        this.events.emit(runId, { type: "resumed", fromSha: sha.slice(0, 12) });
        await this.startRun(issue, state, "continue");
      } catch (e) {
        await this.escalate(issue, runId, `承認内容の反映に失敗しました: ${(e as Error).message}`);
      }
    }
  }

  /* ----------------------------- 共通 ----------------------------- */

  /** 状態ラベルを1つに揃える（他の状態ラベルは外す） */
  private async moveTo(issueId: string, target: string): Promise<void> {
    const all = Object.values(this.cfg.labels).filter((l) => l !== target);
    await this.d.tracker.setLabels(issueId, { add: [target], remove: all });
  }

  /**
   * 自動処理の対象外にして、理由を人に伝える。例外は投げない。
   * トラッカーの更新に失敗しても再起動時に run が再開されないよう、先に state を done にする。
   * 伝えられなかった分は pendingEscalation に残し、次の tick（再起動後も含む）で伝え直す。
   */
  private async escalate(issue: Pick<Issue, "id">, runId: string, message: string): Promise<void> {
    this.actions++;
    this.retryQueue.delete(runId);
    this.unreadableRuns.delete(runId);
    this.pendingEscalations.set(runId, { issueId: issue.id, message });
    this.updateState(runId, (s) => {
      s.status = "done";
      s.pendingEscalation = message;
    });
    await this.deliverEscalation(runId);
  }

  /**
   * state を読む（無ければ state: null）。読めなければ needs-human に引き渡して null を返す。
   * 壊れたファイルは人が直せるように、上書きせず残す。
   */
  private async loadStateOrEscalate(issue: Pick<Issue, "id">, runId: string, note = ""): Promise<{ state: RunStateFile | null } | null> {
    try {
      return { state: loadState(this.cfg.runsRoot, runId) };
    } catch (e) {
      if (!(e instanceof StateUnreadableError)) throw e;
      await this.escalateUnreadable(issue, runId, e, note);
      return null;
    }
  }

  private async escalateUnreadable(issue: Pick<Issue, "id">, runId: string, error: StateUnreadableError, note = ""): Promise<void> {
    this.log("error", "state is unreadable", { runId, error: error.message });
    await this.escalate(
      issue,
      runId,
      [
        `run の状態ファイルを読めないため、処理を止めました。${note}`,
        `- ファイル: \`${error.path}\``,
        `- 理由: ${error.reason}`,
        "ファイルを修復すると続きから再開します。修復できなければ別の場所に移すと新規として始まります（承認済みの回答は引き継がれません）。",
      ].join("\n"),
    );
  }

  /**
   * 起動時に state を読めなかった run を引き渡す。
   * 完了済みの issue に通知したり、再起動のたびに同じコメントを付けたりしないよう、処理中のラベルが付いた open の issue に限る。
   */
  private async escalateUnreadableRuns(): Promise<void> {
    const L = this.cfg.labels;
    for (const [runId, error] of [...this.unreadableRuns]) {
      try {
        const issue = await this.d.tracker.getIssue(issueIdFrom(runId)!);
        this.unreadableRuns.delete(runId);
        if (issue.state !== "open" || !(issue.labels.includes(L.running) || issue.labels.includes(L.blocked))) continue;
        await this.escalateUnreadable(issue, runId, error);
      } catch (e) {
        this.log("error", "failed to check issue of unreadable state; will try again", { runId, error: (e as Error).message });
      }
    }
  }

  private async deliverEscalation(runId: string): Promise<void> {
    const { issueId, message } = this.pendingEscalations.get(runId)!;
    const L = this.cfg.labels;
    try {
      await this.moveTo(issueId, L.needsHuman);
      await this.d.tracker.addComment(issueId, `${message}\n（\`${L.needsHuman}\` を付けました。対応後に \`${L.ready}\` を付け直すと再開します）`);
    } catch (e) {
      this.log("error", "failed to escalate; will try again", { runId, message, error: (e as Error).message });
      return;
    }
    this.clearEscalation(runId);
    this.log("warn", "escalated to human", { runId, message });
  }

  /** 前回までに伝えられなかった needs-human を伝え直す */
  private async flushEscalations(): Promise<void> {
    for (const [runId, { issueId }] of [...this.pendingEscalations]) {
      try {
        const issue = await this.d.tracker.getIssue(issueId);
        if (issue.labels.includes(this.cfg.labels.ready)) {
          this.clearEscalation(runId); // ready が付いている → dispatchReady が点検からやり直す
          continue;
        }
      } catch (e) {
        this.log("error", "failed to escalate; will try again", { runId, error: (e as Error).message });
        continue;
      }
      this.actions++;
      await this.deliverEscalation(runId);
    }
  }

  private clearEscalation(runId: string): void {
    this.pendingEscalations.delete(runId);
    this.updateState(runId, (s) => {
      s.pendingEscalation = undefined;
    });
  }

  /** 既存の state があれば更新する。無い・読めない・書けない場合も例外にしない。 */
  private updateState(runId: string, update: (state: RunStateFile) => void): void {
    try {
      const state = loadState(this.cfg.runsRoot, runId);
      if (!state) return;
      update(state);
      saveState(this.cfg.runsRoot, state);
    } catch (e) {
      this.log("error", "failed to update state", { runId, error: (e as Error).message });
    }
  }
}
