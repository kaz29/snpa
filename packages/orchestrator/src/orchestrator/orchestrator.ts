import { existsSync, lstatSync, mkdirSync, readFileSync, appendFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  CHECK_SNPA_VERSIONS,
  RunRequest,
  StatusUnreadableError,
  SCHEMA_VERSION,
  TOKEN_IN_COMMIT,
  forgetSetup,
  isRetryable,
  findUnseen,
  issueSpecPath,
  issueSpecText,
  loadStatus,
  normalizeNewlines,
  parseSpecLine,
  unseenReason,
  readReceipts,
  readReplies,
  readStatus,
  readStops,
  stateFromExitCode,
  writeClosed,
  writeDraft,
  writeReceipt,
  writeStop,
  type Blocker,
  type RunState,
  type Status,
  type Stop,
  type StopKind,
  t,
} from "@snpa/common";
import { authEntries, hookEnv } from "./auth.js";
import { Completions, newCompletion } from "./completion.js";
import { PROPOSER_TIMEOUT_MS, type Config } from "./config.js";
import { KILL_GRACE_MS } from "./process-group.js";
import type { SlotQueue } from "./slots.js";
import { OrchestratorEvents } from "./events.js";
import { GitTimeoutError, STOP_PUSH_TIMEOUT_MS, type GitOps } from "./git.js";
import { ReviewHooks, newReviewHook } from "./hooks.js";
import { logSentence, TrackerPermissionError, type Issue, type Logger, type Proposer, type Tracker } from "./ports.js";
import { mergeIssueSpec, renderSpecAddendum } from "./proposal.js";
import { judgeReplies, type AcceptableReply, type RejectedReply } from "./replies.js";
import { retireStatus, type RunExit, type RunHandle, type SandboxRunner } from "./runner.js";
import {
  RunStateFile,
  StateUnreadableError,
  emptyTrash,
  listRunIds,
  listStates,
  loadState,
  outDir,
  removeRun,
  runDir,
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
  /** 状態ラベルを変える権限が無いと分かったときに 1 回だけ呼ぶ。呼び出し側は shutdown して終える */
  onPermissionDenied?: () => void;
  /** 完了の hook に渡す環境変数（hookEnv）。省略すれば、このプロジェクトの auth だけを見て作る */
  hookEnv?: NodeJS.ProcessEnv;
  /** `--all` の全体の枠。省略すれば、config.concurrency だけが上限 */
  slots?: SlotQueue;
}

const runIdFor = (issue: Pick<Issue, "number">) => `issue-${issue.number}`;
/** runId から issue の ID を求める（state を読めないとき用）。オーケストレーターの runId でなければ null。 */
const issueIdFrom = (runId: string) => /^issue-(\d+)$/.exec(runId)?.[1] ?? null;
const branchFor = (issue: Pick<Issue, "number">) => `ai/issue-${issue.number}`;

/** 着手できず、時間をおいても直らない */
class CannotStartError extends Error {}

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

/** 仕様ファイルの、リポジトリ内での実際のパス（git に渡す）。中を指すシンボリックリンクなら、リンク先のパス。 */
function repoPath(root: string, file: string): string {
  return existsSync(file) ? relative(realpathSync(root), realpathSync(file)) : relative(root, file);
}

const SPEC_OUTSIDE = t("`spec:` のパスがリポジトリの外（またはシンボリックリンク経由で外）を指しているため、仕様を読み書きできません。", "The `spec:` path points outside the repository (directly or through a symbolic link), so the spec cannot be read or written. ");

/** 本文中の `blocked by #N` を列挙する */
export function parseDependencies(body: string): number[] {
  return [...new Set([...body.matchAll(/blocked by #(\d+)/gi)].map((m) => Number(m[1])))];
}

/** 仕様への反映コミットに付ける Reply-Key の値 */
const replyKey = ({ stop, replyId }: AcceptableReply) => `${stop.uid}/${replyId}`;

type Closed = NonNullable<RunStateFile["lastClosed"]>;

/** 人が GitHub で run を止める操作（docs/stop-run.md） */
type StopSignal = "closed" | "needsHuman" | "notRunning";

interface Running {
  handle: RunHandle;
  issue: Issue;
  /** 止める操作に初めて気づいた時刻(epoch ms)。GitHub の古い応答かもしれないので、間をあけてもう一度確かめる */
  suspectedAt?: number;
  /** 止める操作を確かめ、sandbox に終了を指示した */
  stop?: StopSignal;
}

/** 止める操作を確かめ直すまでの時間。GitHub の応答は、数秒前の内容のことがある */
const STOP_CONFIRM_MS = 10_000;

/** issue にまだ反映できていない状態ラベル。label が null なら「すべて外す」。since はそれを決めた時刻 */
interface PendingLabel {
  issueId: string;
  label: string | null;
  since: string;
}

/** 順番待ちか作成中の回答案 */
interface DraftJob {
  issue: Issue;
  runId: string;
  round: number;
  specPath: string;
  stop: Stop;
}

/** shutdown で、中断した回答案のコマンドが終わるのを待つ上限。コマンドは SIGKILL まで KILL_GRACE_MS かかる */
const DRAFT_STOP_WAIT_MS = KILL_GRACE_MS + 1_000;

/** 停止として記録する内容 */
interface StopInput {
  kind: StopKind;
  message: string;
  /** resume で再開できるか。着手処理中の停止や、state が無い・読めない run では再開できない（abort のみ） */
  resumable: boolean;
  blockers?: Blocker[];
  lastReview?: Status["lastReview"];
  error?: Status["error"];
  /** 停止と同時に state へ保存する変更 */
  patch?: Partial<RunStateFile>;
}

/** 回答を反映できず、やり直しても直らない。回答を却下し、人に書き直してもらう。 */
class UnusableReplyError extends Error {}

/**
 * ポーリング型オーケストレーター（Symphony 方式）。
 * 状態はトラッカーのラベルと runs/<runId>/ のファイルにのみ持ち、DBは使わない。
 * 人とのやり取りは stops/ / replies/ / receipts/ で行う（docs/human-loop.md）。
 */
export class Orchestrator {
  private readonly cfg: Config;
  private readonly running = new Map<string, Running>();
  private readonly finished: RunExit[] = [];
  /** runId → 再開してよい時刻(epoch ms) */
  private readonly retryQueue = new Map<string, number>();
  /** runId → issue にまだ反映できていない状態ラベル（次の tick でやり直す） */
  private readonly pendingLabels = new Map<string, PendingLabel>();
  /** 完了した run の、残っている Draft の解除とコメント */
  private readonly completions: Completions;
  /** 完了した run の、まだ成功していない hook の呼び出し */
  private readonly hooks: ReviewHooks;
  /** ワークスペースの準備に失敗し、次に試す時刻を待っている issue。ラベルは ready のままなので、再起動で忘れてもよい */
  private readonly prepareRetries = new Map<string, { failures: number; at: number }>();
  /** 本文の表示結果を続けて取れず、次に読み直す時刻を待っている issue。再起動で忘れてもよい */
  private readonly htmlRetries = new Map<string, { failures: number; at: number }>();
  /** runId → 反映に失敗した回答、失敗した回数、やり直してよい時刻(epoch ms) */
  private readonly replyRetries = new Map<string, { replyId: string; failures: number; at: number }>();
  /** 仕様に反映済みと確かめた回答（Reply-Key）。人の次の回答を待つ間、tick のたびにリモートを見ないため */
  private readonly reflectedReplies = new Set<string>();
  /** 起動時に停止が未解決だった run（次の tick で、issue が閉じていないかと、回答案の有無を確認する） */
  private readonly recoveredStops = new Set<string>();
  /** 起動時の復旧に失敗した run と、最後に読めた state の status（tick でやり直す。済むまで、着手、回答の適用、片付けをしない） */
  private readonly unrecovered = new Map<string, RunStateFile["status"] | undefined>();
  /** 起動時に state.json を読めなかった run（次の tick で issue を確認して引き渡す） */
  private readonly unreadableRuns = new Map<string, StateUnreadableError>();
  /** 前回のオーケストレーターが残した sandbox が、まだ動いている run。消えるまで起動しない */
  private readonly orphans = new Set<string>();
  /** 片付けの対象を次に調べる時刻(epoch ms) */
  private nextCleanAt = 0;
  /** runId → これより前には保持期間が過ぎない時刻(epoch ms)。それまでは issue を確かめない */
  private readonly keepUntil = new Map<string, number>();
  /** 停止の uid → 作成中と順番待ちの回答案。古いものから 1 件ずつ作る */
  private readonly drafts = new Map<string, DraftJob>();
  /** 列を処理している間の Promise */
  private drafting: Promise<void> | null = null;
  /** shutdown で、作成中の回答案を中断する */
  private readonly draftAbort = new AbortController();
  /** shutdown が呼ばれた。以後は sandbox を起動しない */
  private stopping = false;
  /** 状態ラベルの変更が権限の不足で断られた。時間をおいても直らないので、以後は何も進めない */
  private denied = false;
  private readonly events: OrchestratorEvents;
  private readonly log: Logger;
  private readonly now: () => Date;
  private actions = 0;
  /** この tick で全体の枠を取れなかった。同じ tick の後の処理が、先に待っている run を追い越さないようにする */
  private noSlot = false;

  constructor(private readonly d: Deps) {
    this.cfg = d.config;
    this.now = d.now ?? (() => new Date());
    this.log = d.log ?? (() => {});
    this.events = new OrchestratorEvents(this.cfg.runsRoot, this.now);
    this.completions = new Completions({
      config: this.cfg,
      tracker: d.tracker,
      log: this.log,
      updateState: (runId, update) => this.updateState(runId, update),
      labelPending: (runId) => this.pendingLabels.has(runId),
      denied: () => this.denied,
      acted: () => this.actions++,
      onRelabeled: (runId) => this.hooks.cancel(runId, undefined, t(`${this.cfg.labels.ready} が付け直されたので`, `because ${this.cfg.labels.ready} was added again`)),
    });
    this.hooks = new ReviewHooks({
      config: this.cfg,
      tracker: d.tracker,
      env: d.hookEnv ?? hookEnv(authEntries(this.cfg.auth).map((e) => e.variable)),
      log: this.log,
      now: this.now,
      updateState: (runId, update) => this.updateState(runId, update),
      waiting: (runId) => this.pendingLabels.has(runId) || this.completions.hasReady(runId),
      halted: () => this.stopping || this.denied,
      acted: () => this.actions++,
    });
  }

  get runningCount(): number {
    return this.running.size;
  }
  /** 作成中と順番待ちの回答案の件数 */
  get pendingDrafts(): number {
    return this.drafts.size;
  }
  get pendingRetries(): number {
    return this.retryQueue.size + this.prepareRetries.size + this.htmlRetries.size;
  }

  /**
   * 再起動後の復旧: state.json から「実行中だったもの」「再試行待ち」「反映できていないラベル」「投稿できていないコメント」「外していない Draft」を拾い直す。
   */
  recover(): void {
    const { states, broken } = listStates(this.cfg.runsRoot);
    for (const { runId, error } of broken) {
      this.log("error", "state is unreadable; not recovering", { runId, error: error.message });
      if (issueIdFrom(runId)) this.unreadableRuns.set(runId, error);
    }
    const byRun = new Map(states.map((s) => [s.runId, s]));
    const unreadable = new Set(broken.map((b) => b.runId));
    for (const runId of new Set([...byRun.keys(), ...listRunIds(this.cfg.runsRoot)])) {
      if (this.orphanAlive(runId)) this.orphans.add(runId);
      try {
        this.recoverRun(runId, byRun.get(runId) ?? null, unreadable.has(runId));
      } catch (e) {
        this.unrecovered.set(runId, byRun.get(runId)?.status);
        this.log("error", "failed to recover run; will try again", { runId, error: (e as Error).message });
      }
    }
    if (this.retryQueue.size) this.log("info", "recovered runs", { runs: [...this.retryQueue.keys()] });
  }

  /** 起動時の復旧に失敗した run を、読み直してやり直す。 */
  private retryRecovery(): void {
    for (const [runId, lastStatus] of [...this.unrecovered]) {
      try {
        let state: RunStateFile | null = null;
        let unreadable = false;
        try {
          state = loadState(this.cfg.runsRoot, runId);
        } catch (e) {
          if (!(e instanceof StateUnreadableError)) throw e;
          unreadable = true;
          if (issueIdFrom(runId)) this.unreadableRuns.set(runId, e);
        }
        if (state) this.unrecovered.set(runId, state.status);
        // 反映した後に state.json へ記録できていないことがある。読み直すと、同じコメントやラベルを繰り返す
        this.recoverRun(runId, state, unreadable, lastStatus !== undefined);
        // 待つ間に state.json が無くなった。issue を確かめてから扱いを決めるので、startRetry に任せる
        const lost = !state && !unreadable && (lastStatus === "running" || lastStatus === "retry_wait");
        if (lost && !this.recoveredStops.has(runId)) this.retryQueue.set(runId, 0);
        this.unrecovered.delete(runId);
        this.actions++;
        this.log("info", "recovered run", { runId });
      } catch (e) {
        this.log("error", "failed to recover run; will try again", { runId, error: (e as Error).message });
      }
    }
  }

  /** 残っている sandbox に終了を求め、まだ動いているかを返す。確かめられなければ、二重に動かさないよう「動いている」とみなす。 */
  private orphanAlive(runId: string): boolean {
    try {
      const alive = this.d.runner.stopOrphan(outDir(this.cfg.runsRoot, runId));
      if (alive) this.log("warn", "sandbox from a previous orchestrator is still running; stopping it", { runId });
      return alive;
    } catch (e) {
      this.log("error", "cannot tell whether a previous sandbox is still running; not starting", { runId, error: (e as Error).message });
      return true;
    }
  }

  /** 1 件の run を復旧する。順序は docs/human-loop.md「再起動時の復旧」。loaded は、残っているラベルと用事を読み込み済みか */
  private recoverRun(runId: string, state: RunStateFile | null, unreadable: boolean, loaded = false): void {
    if (state && !loaded) {
      if (state.pendingLabel) this.pendingLabels.set(runId, { issueId: state.issueId, ...state.pendingLabel });
      this.completions.load(state);
      this.hooks.load(state);
    }
    if (state) this.settleClosed(state);
    this.closeAccepted(runId);

    const last = readStops(this.dir(runId)).at(-1);
    if (last) this.supersedeOlderStops(runId, last.stopId);
    // closed.json を書けなくても、state で確定していれば解決済み
    if (last && !last.closed && state?.lastClosed?.stopId !== last.stopId) {
      this.recoveredStops.add(runId);
      // 読めない停止は processReplies で作り直す。state を読めない run は stopUnreadableRuns に任せる
      if (last.stop.ok && !unreadable) this.continueStop(runId, state, last.stop.value);
      return; // 人の回答待ち。sandbox は再開しない
    }
    if (state?.status === "running") this.retryQueue.set(runId, 0); // プロセスは失われている → 即再開
    else if (state?.status === "retry_wait") this.retryQueue.set(runId, state.retryAt ? Date.parse(state.retryAt) : 0);
  }

  /** 停止を書いた後、state に記録する前に落ちた run の、停止の記録を続ける。 */
  private continueStop(runId: string, state: RunStateFile | null, stop: Stop): void {
    if (state?.currentStopId === stop.stopId && state.status === "waiting_human") return;
    const issueId = state?.issueId ?? issueIdFrom(runId);
    if (!issueId) return;
    const pending = { label: this.stopLabel(stop.kind), since: stop.createdAt };
    this.pendingLabels.set(runId, { issueId, ...pending });
    if (!state) return;
    const unrecorded = state.currentStopId !== stop.stopId;
    if (unrecorded && stop.kind === "blocked") state.round++;
    Object.assign(state, { status: "waiting_human", currentStopId: stop.stopId, pendingLabel: pending, instructions: undefined });
    saveState(this.cfg.runsRoot, state);
    if (unrecorded) this.emit(runId, { type: "stop_recorded", stopId: stop.stopId, kind: stop.kind });
    this.log("info", "continued recording stop", { runId, stopId: stop.stopId });
  }

  /** 起動時に停止が未解決だった run について、issue が閉じていれば停止を閉じ、回答案が無ければ作り直す。 */
  private async checkRecoveredStops(): Promise<void> {
    for (const runId of [...this.recoveredStops]) {
      if (this.unrecovered.has(runId)) continue; // 停止の記録を続けてから確かめる
      try {
        const last = readStops(this.dir(runId)).at(-1);
        const state = this.loadStateOrNull(runId);
        const issueId = state?.issueId ?? issueIdFrom(runId);
        if (!last || last.closed || !issueId) {
          this.recoveredStops.delete(runId);
          continue;
        }
        const issue = await this.d.tracker.getIssue(issueId);
        if (issue.state !== "open") {
          await this.closeForIssue(issueId, runId, last.stopId, state);
          this.recoveredStops.delete(runId);
          continue;
        }
        this.recoveredStops.delete(runId);
        const stop = last.stop.ok ? last.stop.value : null;
        if (stop?.kind !== "blocked" || last.draft || state?.currentStopId !== stop.stopId) continue;
        if (state.round > this.cfg.maxProposalRounds) continue;
        this.actions++;
        this.enqueueDraft(issue, state, stop);
      } catch (e) {
        this.log("error", "failed to check recovered stop; will try again", { runId, error: (e as Error).message });
      }
    }
  }

  /** 1回分のポーリング。何か処理したら件数を返す（0 なら静か）。 */
  async tick(): Promise<number> {
    this.actions = 0;
    this.noSlot = false;
    try {
      await this.runSteps();
    } finally {
      // この tick で起動したいものが無ければ（取得に失敗した場合も含む）、待ちを残さない。残すと、ほかのプロジェクトが枠を使えない
      if (!this.noSlot) this.d.slots?.withdraw();
    }
    return this.actions;
  }

  private async runSteps(): Promise<void> {
    for (const runId of [...this.orphans]) if (!this.orphanAlive(runId)) this.orphans.delete(runId);
    for (const step of [
      this.retryRecovery,
      this.flushLabels,
      this.flushCompletions,
      this.stopUnreadableRuns,
      this.checkRecoveredStops,
      this.drainFinished,
      this.flushHooks,
      this.stopRequested,
      this.startDueRetries,
      this.processReplies,
      this.dispatchReady,
      this.cleanClosed,
    ]) {
      if (this.denied) break;
      await step.call(this);
    }
  }

  /** 全体の枠を予約し、返す関数を返す。空きが無ければ null。予約は起動の準備（await）の前に行う */
  private reserveSlot(): (() => void) | null {
    if (!this.d.slots) return () => {};
    const release = this.noSlot ? null : this.d.slots.reserve();
    if (!release) this.noSlot = true;
    return release;
  }

  /**
   * 閉じた issue の run が残した volume などを消す。issue の確認に API を使うので、cleanIntervalMs ごとに行う。
   * 失敗したら次の機会にやり直す。開き直された issue は、次の起動で依存を入れ直して続けられる。
   */
  private async cleanClosed(): Promise<void> {
    if (this.now().getTime() < this.nextCleanAt) return;
    this.nextCleanAt = this.now().getTime() + this.cfg.sandbox.cleanIntervalMs;
    for (const { runId, issueId, needsClean } of listStates(this.cfg.runsRoot).states) {
      if (this.stopping) return;
      if (!needsClean || this.running.has(runId) || this.retryQueue.has(runId) || this.orphans.has(runId) || this.unrecovered.has(runId)) continue;
      try {
        if ((await this.d.tracker.getIssue(issueId)).state === "open") continue;
        await this.d.runner.clean(outDir(this.cfg.runsRoot, runId));
        const state = this.loadStateOrNull(runId);
        if (state) saveState(this.cfg.runsRoot, { ...state, needsClean: false });
        this.actions++;
        this.log("info", "cleaned up run of closed issue", { runId });
      } catch (e) {
        this.log("error", "failed to clean up run; will try again", { runId, error: (e as Error).message });
      }
    }
    await this.removeExpired();
  }

  /** 閉じてから保持期間を過ぎた issue の、run のファイルを消す。失敗したら次の機会にやり直す（docs/orchestrator.md「runs/ の保持期間」）。 */
  private async removeExpired(): Promise<void> {
    if (this.cfg.runsRetentionDays === null) return;
    const retentionMs = this.cfg.runsRetentionDays * 24 * 60 * 60_000;
    try {
      await emptyTrash(this.cfg.runsRoot);
    } catch (e) {
      this.log("error", "failed to delete leftover run files; will try again", { error: (e as Error).message });
    }
    for (const runId of listRunIds(this.cfg.runsRoot)) {
      if (this.stopping) return;
      if (this.now().getTime() < (this.keepUntil.get(runId) ?? 0)) continue;
      try {
        await this.removeIfExpired(runId, retentionMs);
      } catch (e) {
        this.log("error", "failed to delete run files; will try again", { runId, error: (e as Error).message });
      }
    }
  }

  private async removeIfExpired(runId: string, retentionMs: number): Promise<void> {
    if (this.running.has(runId) || this.retryQueue.has(runId) || this.orphans.has(runId) || this.unrecovered.has(runId)) return;
    let state: RunStateFile | null;
    try {
      state = loadState(this.cfg.runsRoot, runId);
    } catch (e) {
      if (e instanceof StateUnreadableError) return; // 人が直せるように残す。ログには recover などが出している
      throw e;
    }
    if (state?.status === "running" || state?.status === "retry_wait") return;
    if (state?.needsClean) return; // volume の片付けが先

    const issueId = state?.issueId ?? issueIdFrom(runId)!;
    const issue = await this.d.tracker.getIssue(issueId);
    const now = this.now().getTime();
    // 開いている issue は、今閉じても保持期間の分は残る。それまで API を使わない
    const closedAt = issue.state === "open" ? now : Date.parse(issue.closedAt ?? "");
    if (Number.isNaN(closedAt)) throw new Error(t("issue が閉じた時刻を取得できません", "Cannot get the time the issue was closed"));
    if (issue.state === "open" || now < closedAt + retentionMs) {
      this.keepUntil.set(runId, closedAt + retentionMs);
      return;
    }

    const last = readStops(this.dir(runId)).at(-1);
    if (last && !last.closed) await this.closeForIssue(issueId, runId, last.stopId, state);
    if (this.pendingLabels.has(runId) || this.completions.hasComment(runId) || this.hooks.blocksRemoval(runId)) return; // 消すと、やり直せなくなる
    const out = outDir(this.cfg.runsRoot, runId);
    // state.json が無いと、片付けたかどうか分からない
    if (!state && existsSync(out)) await this.d.runner.clean(out);

    try {
      await removeRun(this.cfg.runsRoot, runId);
    } finally {
      if (!existsSync(this.dir(runId))) this.forgetRun(runId);
    }
    this.actions++;
    this.log("info", "deleted run files of closed issue", { runId, closedAt: issue.closedAt });
  }

  /** ファイルを消した run について、覚えていることを捨てる。issue を開き直したら、新しい run として始める。 */
  private forgetRun(runId: string): void {
    this.keepUntil.delete(runId);
    this.replyRetries.delete(runId);
    this.completions.forget(runId); // 保持期間を過ぎても Draft を外せていなければ、あきらめる
    this.hooks.forget(runId);
    this.recoveredStops.delete(runId);
    this.unreadableRuns.delete(runId);
    this.events.forget(runId);
  }

  /**
   * 子プロセスを止め、すべて終わるまで待つ。回答案の作成は中断して少しだけ待ち、順番待ちの分は始めない
   * 再起動時は recover で再開される）。実行中の hook は子プロセスごと止める。以後の tick は sandbox も hook も起動しない。
   */
  async shutdown(): Promise<void> {
    this.stopping = true;
    this.d.slots?.withdraw();
    const handles = [...this.running.values()].map((r) => r.handle);
    for (const h of handles) h.cancel();
    this.draftAbort.abort(new Error(t("終了するので、回答案の作成を中断しました", "Exiting, so drafting answers was interrupted")));
    let timer: NodeJS.Timeout | undefined;
    const draftStopped = Promise.race([this.drafting, new Promise((r) => (timer = setTimeout(r, DRAFT_STOP_WAIT_MS)))]).finally(() => clearTimeout(timer));
    await Promise.all([draftStopped, this.hooks.shutdown(), ...handles.map((h) => h.done)]);
  }

  /* ---------------------------- dispatch ---------------------------- */

  private async dispatchReady(): Promise<void> {
    const L = this.cfg.labels;
    if (this.stopping || this.noSlot || this.running.size >= this.cfg.concurrency) return;
    const ready = await this.d.tracker.listByLabel(L.ready);
    const readyRuns = new Set(ready.map(runIdFor));
    for (const retries of [this.prepareRetries, this.htmlRetries]) {
      for (const runId of retries.keys()) if (!readyRuns.has(runId)) retries.delete(runId); // 人が ready を外した
    }
    for (const listed of ready) {
      if (this.denied || this.running.size >= this.cfg.concurrency) break;
      const runId = runIdFor(listed);
      if (this.running.has(runId) || this.retryQueue.has(runId) || this.orphans.has(runId) || this.unrecovered.has(runId)) continue;
      if (this.pendingLabels.has(runId)) continue; // 残っていた ready で再開しないよう、ラベルの反映を先に済ませる
      if (Math.max(this.prepareRetries.get(runId)?.at ?? 0, this.htmlRetries.get(runId)?.at ?? 0) > this.now().getTime()) continue;

      // GitHub の一覧は数秒遅れることがある。外したはずの ready で二重に着手しないよう、最新の状態で確かめる
      let issue: Issue;
      try {
        issue = await this.d.tracker.getIssue(listed.id);
      } catch (e) {
        this.log("error", "failed to get issue; will try again", { runId, error: (e as Error).message });
        continue;
      }
      if (issue.state !== "open" || !issue.labels.includes(L.ready)) continue;
      if (issue.labels.includes(L.blocked)) continue; // 回答待ち。仕切り直すには先に abort する

      // 事前点検は規則だけで行う。指示書の内容は sandbox の spec_analysis が点検する（D35）
      const cannotStart = (message: string) => this.recordStop(issue, runId, { kind: "needs_human", message, resumable: false });
      // 隠した `spec:` や `blocked by` を読まないよう、本文のほかの点検より先に見る
      const unseen = findUnseen(issue.body, issue.bodyHtml);
      if (unseen?.why === "no-html") {
        const failures = (this.htmlRetries.get(runId)?.failures ?? 0) + 1;
        if (failures <= this.cfg.maxRetries) {
          const wait = this.cfg.retryBackoffMs * 2 ** (failures - 1);
          this.htmlRetries.set(runId, { failures, at: this.now().getTime() + wait });
          this.log("error", "failed to get rendered issue body; will try again", { issue: issue.number, failures, wait });
          continue;
        }
      } else {
        this.htmlRetries.delete(runId);
      }
      if (unseen) {
        await cannotStart(t(`着手できません。${unseenReason(unseen)}それでも使えなければ、本文を確かめて消すか、指示書をファイルにして \`spec: <指示書のパス>\` で指定し（本文からは消してください）、\`${L.ready}\` を付け直してください。`, `Cannot start. ${unseenReason(unseen)} If it still cannot be used, check the body and delete it, or put the spec in a file and point to it with \`spec: <spec path>\` (remove it from the body), then add \`${L.ready}\` again.`));
        continue;
      }
      const specLine = parseSpecLine(issue.body);
      const stack = issue.labels.find((l) => l.startsWith("stack:"))?.slice(6) ?? this.cfg.defaultStack;
      if (!stack) {
        await cannotStart(t("着手できません。`stack:<名前>` ラベル（または既定スタックの設定）が必要です。", "Cannot start. A `stack:<name>` label (or a default stack in the config) is required."));
        continue;
      }
      if (specLine === "invalid") {
        await cannotStart(t("着手できません。本文の `spec:` の行からパスを読めません。`spec: <指示書のパス>` と、1 行に空白の無いパスだけを書いてください。本文を指示書にするなら、行を消してください（yaml などの例は、コードブロックに入れてください）。", "Cannot start. Cannot read a path from the `spec:` line in the body. Write only `spec: <spec path>` with a single path without spaces on the line. To use the body as the spec, remove the line (put examples such as yaml in a code block)."));
        continue;
      }
      // spec: の行が無ければ、本文を指示書にする（docs/issue-spec.md）
      const issueSpec = specLine ? undefined : issueSpecText(issue.body);
      if (issueSpec === "") {
        await cannotStart(t("着手できません。本文が空です。本文に指示を書くか、`spec: <指示書のパス>` の行を書いてください。", "Cannot start. The body is empty. Write instructions in the body, or write a `spec: <spec path>` line."));
        continue;
      }
      const specPath = specLine ? specLine.path : issueSpecPath(issue.number);
      if (!isSafeSpecPath(specPath)) {
        await cannotStart(t(`着手できません。\`spec:\` にはリポジトリ内の相対パスを指定してください（絶対パス、\`..\` でリポジトリの外を指すもの、\`.git\` 配下は使えません）。`, `Cannot start. Specify a relative path inside the repository for \`spec:\` (absolute paths, paths that leave the repository with \`..\`, and paths under \`.git\` cannot be used).`));
        continue;
      }
      // 依存を取得できなければ、閉じたとは言えないので待つ。例外を tick まで出すと、後ろの issue と片付けまで止まる
      let waitingFor: number | undefined;
      for (const n of parseDependencies(issue.body)) {
        try {
          if ((await this.d.tracker.getIssue(String(n))).state !== "open") continue;
          this.log("info", "dependency still open; skipping", { issue: issue.number, dependency: n });
        } catch (e) {
          this.log("error", "failed to get dependency; will try again", { issue: issue.number, dependency: n, error: (e as Error).message });
        }
        waitingFor = n;
        break;
      }
      if (waitingFor !== undefined) continue;
      if (issueSpec !== undefined) {
        const checked = await this.checkBody(issue);
        if (checked === "retry") continue;
        if (checked === "edited") {
          await cannotStart(t(`着手できません。\`${L.ready}\` を付けた後に本文が編集されたか、付けた時刻を確かめられません。本文を確かめてから、\`${L.ready}\` を付け直してください。`, `Cannot start. The body was edited after \`${L.ready}\` was added, or the time it was added cannot be confirmed. Check the body, then add \`${L.ready}\` again.`));
          continue;
        }
      }

      const loaded = await this.loadStateOrStop(issue, runId);
      if (!loaded) continue;
      const release = this.reserveSlot();
      if (!release) break;
      try {
        const existing = loaded.state;
        let state: RunStateFile;
        try {
          const branch = branchFor(issue);
          forgetSetup(outDir(this.cfg.runsRoot, runId)); // 書きかけを捨てるので、setup が作ったファイルも消えるかもしれない
          const workdir = workDir(this.cfg.runsRoot, runId);
          const baseSha = await this.d.git.prepareWorkspace({
            cloneUrl: this.cfg.repo.cloneUrl,
            workdir,
            baseBranch: this.cfg.repo.baseBranch,
            branch,
            onLeft: (what, error) => {
              if (what === "files") this.log("warn", "failed to discard some leftovers", { runId, error });
              else this.log("warn", "discarded leftovers may remain in git", { runId, workdir, error });
            },
          });
          if (existing) await this.d.git.syncBranch(workDir(this.cfg.runsRoot, runId), branch);
          if (issueSpec !== undefined) await this.commitIssueSpec(issue.number, branch, issueSpec, existing?.issueSpec);
          state = existing
            ? { ...existing, issueTitle: issue.title, specPath, stack, retries: 0, round: 0, instructions: undefined } // 人が再度 ready にした = 仕切り直し
            : RunStateFile.parse({
                runId, issueId: issue.id, issueNumber: issue.number, issueTitle: issue.title, branch, baseSha, specPath, stack, status: "running",
              });
          if (issueSpec !== undefined) state.issueSpec = issueSpec;
          const last = readStops(this.dir(runId)).at(-1);
          if (last && !last.closed) state.lastClosed = { stopId: last.stopId, reason: "restarted" };
          this.prepareRun(state, issue, "restart");
          saveState(this.cfg.runsRoot, state);
          if (!existing) this.emit(runId, { type: "branch_created", branch, baseSha });
        } catch (e) {
          const error = (e as Error).message;
          if (e instanceof CannotStartError) {
            await cannotStart(t(`着手できません。${error}`, `Cannot start. ${error}`));
            continue;
          }
          const failures = (this.prepareRetries.get(runId)?.failures ?? 0) + 1;
          // 通信の一時的な失敗なら、ready のまま後で試す。時間切れは、待つ間ほかの run の処理も止まるので、繰り返さない
          if (failures <= this.cfg.maxRetries && !(e instanceof GitTimeoutError)) {
            const wait = this.cfg.retryBackoffMs * 2 ** (failures - 1);
            this.prepareRetries.set(runId, { failures, at: this.now().getTime() + wait });
            this.log("error", "failed to prepare workspace; will try again", { runId, failures, wait, error });
            continue;
          }
          await cannotStart(t(`ワークスペースの準備に失敗しました${failures > 1 ? `（${failures} 回試しました）` : ""}: ${error}`, `Failed to prepare the workspace${failures > 1 ? ` (tried ${failures} times)` : ""}: ${error}`));
          continue;
        }
        this.prepareRetries.delete(runId);
        this.settleClosed(state);
        await this.launch(issue, state, existing ? "resume" : "new", release);
      } finally {
        if (!this.running.has(runId)) release(); // 起動しなかった
      }
    }
  }

  /**
   * 指示書にする本文を、`ai:ready` を付けた人が見たものとみなせるか。
   * issue の作者は、権限が無くても本文を編集できる。確かめられなければ決めつけず、次の tick でやり直す。
   */
  private async checkBody(issue: Issue): Promise<"ok" | "edited" | "retry"> {
    try {
      const { body, editedAt, labeledAt } = await this.d.tracker.readBody(issue.id, this.cfg.labels.ready);
      // 点検した後に変わった。改行は、API によって違っても、指示書にするときにそろえるので同じとみなす
      if (normalizeNewlines(body) !== normalizeNewlines(issue.body)) {
        this.log("info", "issue body differs from the checked one; will try again", { issue: issue.number });
        return "retry";
      }
      if (editedAt === null) return "ok";
      // 時刻は秒単位なので、同じならどちらが先か分からない
      return labeledAt !== null && Date.parse(editedAt) < Date.parse(labeledAt) ? "ok" : "edited";
    } catch (e) {
      this.log("error", "failed to check issue body; will try again", { issue: issue.number, error: (e as Error).message });
      return "retry";
    }
  }

  /** 本文を、作業ブランチの指示書としてコミットして push する。途中で落ちてもやり直せるよう、HEAD の内容で判断する。 */
  private async commitIssueSpec(issueNumber: number, branch: string, next: string, previous: string | undefined): Promise<void> {
    const { git } = this.d;
    const wd = workDir(this.cfg.runsRoot, runIdFor({ number: issueNumber }));
    const path = issueSpecPath(issueNumber);
    const parts = path.split("/");
    const link = parts.map((_, i) => parts.slice(0, i + 1).join("/")).find((p) => lstatSync(join(wd, p), { throwIfNoEntry: false })?.isSymbolicLink());
    if (link) throw new CannotStartError(t(`本文を書く場所（\`${path}\`）の \`${link}\` がシンボリックリンクです。`, `\`${link}\` in the place where the body is written (\`${path}\`) is a symbolic link.`));
    const file = await git.readFile(wd, path);
    const text = mergeIssueSpec({ file, previous, next, issueNumber });
    if (text === null) {
      throw new CannotStartError(
        t(`ブランチ \`${branch}\` の \`${path}\` には、issue の本文から作ったものではない変更があります。上書きすると失われるので、どちらを使うかを決めてください。\n`, `\`${path}\` on branch \`${branch}\` has changes that were not made from the issue body. Overwriting would lose them, so decide which one to use.\n`) +
          t(`- ファイルを使う: 本文に \`spec: ${path}\` の行を書く\n`, `- Use the file: write a \`spec: ${path}\` line in the body\n`) +
          t(`- 本文を使う: 要る内容を本文に写し、ブランチ \`${branch}\` からファイルを消す\n`, `- Use the body: copy what you need into the body, and delete the file from branch \`${branch}\`\n`) +
          t(`その後、\`${this.cfg.labels.ready}\` を付け直してください。`, `Then add \`${this.cfg.labels.ready}\` again.`),
      );
    }
    if (text === file) return;
    mkdirSync(dirname(join(wd, path)), { recursive: true });
    writeFileSync(join(wd, path), text);
    await git.commit(wd, `docs(spec): use the body of issue #${issueNumber}`, [path]);
    await git.push(wd, branch);
  }

  /**
   * 起動する run の state を用意する。保存は呼び出し側が行う（他の変更と 1 回の書き込みにまとめるため）。
   * - restart: 新規・仕切り直し。ループを最初から数える
   * - continue: ブロッカーへの回答・自動再試行・再起動復旧。前回のループ番号を引き継ぐ
   */
  private prepareRun(state: RunStateFile, issue: Issue, start: "restart" | "continue"): void {
    const out = outDir(this.cfg.runsRoot, state.runId);
    if (start === "continue") {
      // status.json は下で退避するので、あれば直前の attempt のもの。書かずに落ちたなら state の値のまま
      state.loopStart = Math.max(state.loopStart, readStatus(out)?.loop.current ?? 0);
      // 退避した後、呼び出し側が保存する前に落ちても失わないよう、ループ番号だけ先に保存する
      const saved = loadState(this.cfg.runsRoot, state.runId);
      if (saved) saveState(this.cfg.runsRoot, { ...saved, loopStart: state.loopStart });
    } else {
      state.loopStart = 0;
    }
    // running を保存するより先に退避する。running の run に残っている最終の状態は、まだ扱っていない結果とみなすため
    retireStatus(out);
    state.issueTitle ??= issue.title;
    state.status = "running";
    state.needsClean = true;
    // 前の完了の Draft の解除は取りやめる。次に完了したときに外す
    this.completions.cancelReady(state.runId, state);
    this.hooks.cancel(state.runId, state);
    state.pendingLabel = { label: this.cfg.labels.running, since: this.now().toISOString() };
  }

  /** 保存済みの state で sandbox を起動する。ラベルの更新に失敗しても起動し、ラベルは次の tick でやり直す。例外は投げない。 */
  private async launch(issue: Issue, state: RunStateFile, mode: "new" | "resume", release: () => void): Promise<void> {
    const { runId } = state;
    if (this.stopping) return; // state は running で保存済み。次の起動で recover が再開する
    this.actions++;
    this.unreadableRuns.delete(runId);
    const since = state.pendingLabel?.since ?? this.now().toISOString();
    this.pendingLabels.set(runId, { issueId: issue.id, label: this.cfg.labels.running, since });
    if (await this.applyLabel(runId)) state.pendingLabel = undefined;
    // ラベルの更新を待つ間に shutdown が呼ばれていれば起動しない。ここで起動した子は shutdown が待つ対象に入らず、止められずに残る
    if (this.stopping) return;
    let handle: RunHandle;
    try {
      handle = this.d.runner.start(
        RunRequest.parse({
          schemaVersion: SCHEMA_VERSION,
          runId,
          mode,
          issue: { id: issue.id, title: state.issueTitle ?? issue.title, url: issue.url },
          specPath: state.specPath,
          stack: state.stack,
          maxLoops: this.cfg.maxLoops,
          loopStart: Math.min(state.loopStart, this.cfg.maxLoops), // 途中で maxLoops を下げた場合
          outputDir: outDir(this.cfg.runsRoot, runId),
          workdir: workDir(this.cfg.runsRoot, runId),
          git: { baseBranch: this.cfg.repo.baseBranch, branch: state.branch, baseSha: state.baseSha },
          github: { owner: this.cfg.repo.owner, repo: this.cfg.repo.name, apiBase: this.cfg.repo.apiBase },
          resolutions: state.resolutions,
          instructions: state.instructions,
        }),
      );
    } catch (e) {
      await this.startFailed(issue, state, e as Error);
      return;
    }
    this.running.set(runId, { handle, issue });
    this.retryQueue.delete(runId);
    // 枠は sandbox が終わった時点で返す。結果の扱いをやり直している間も、ほかのプロジェクトを止めない
    void handle.done.then((exit) => {
      release();
      this.finished.push(exit);
    });
    this.log("info", "run started", { runId, mode });
  }

  /* ------------------------- 終了時の振り分け ------------------------- */

  private async drainFinished(): Promise<void> {
    for (const exit of this.finished.splice(0)) {
      const { runId } = exit;
      const r = this.running.get(runId);
      if (!r) continue;
      this.actions++;
      // 1 件の失敗で他の run を止めない。処理が済むまで running に残し、結果を扱う前に起動し直さない
      try {
        // shutdown で止めたものは、再起動後に recover が拾う。人が止めたものも、shutdown と重なればそちらに任せる
        if (r.stop ? !this.stopping : !exit.cancelledByUs) await this.handleExit(r.issue, exit, r.stop);
      } catch (e) {
        this.log("error", "failed to handle exit; will try again", { runId, error: (e as Error).message });
        // 再試行を予約済みなら、そちらに任せる
        if (!this.retryQueue.has(runId)) {
          this.finished.push(exit);
          continue;
        }
      }
      this.running.delete(runId);
    }
  }

  /* --------------------- 人が実行中の run を止める --------------------- */

  /** 人が run を止める操作をしていれば、その種類。複数あれば、閉じたことを優先する */
  private stopSignal(issue: Issue): StopSignal | null {
    const L = this.cfg.labels;
    if (issue.state !== "open") return "closed";
    if (issue.labels.includes(L.needsHuman)) return "needsHuman";
    return issue.labels.includes(L.running) ? null : "notRunning";
  }

  /**
   * 実行中の run のうち、人が止める操作をしたものに終了を指示する。終わるのは待たず、後の drainFinished で扱う。
   * 誤って止めないよう、一覧だけでは決めずに issue を取得し、間をあけて 2 回確かめる。取得できなければ何も決めない。
   */
  private async stopRequested(): Promise<void> {
    // ラベルを付けられていない run は、外されたのかを区別できない。終わった run には、結果の処理だけが残っている
    const targets = [...this.running].filter(([runId, r]) => !r.stop && !this.pendingLabels.has(runId) && !this.finished.some((e) => e.runId === runId));
    if (this.stopping || !targets.length) return;
    let listed: Map<string, Issue>;
    try {
      listed = new Map((await this.d.tracker.listByLabel(this.cfg.labels.running)).map((i) => [i.id, i]));
    } catch (e) {
      this.log("error", "failed to list running issues; will try again", { error: (e as Error).message });
      return;
    }
    for (const [runId, r] of targets) {
      const found = listed.get(r.issue.id);
      if (found && !this.stopSignal(found)) {
        r.suspectedAt = undefined;
        continue;
      }
      let signal: StopSignal | null;
      try {
        signal = this.stopSignal(await this.d.tracker.getIssue(r.issue.id));
      } catch (e) {
        this.log("error", "failed to get running issue; will try again", { runId, error: (e as Error).message });
        continue;
      }
      if (!signal) {
        r.suspectedAt = undefined;
        continue;
      }
      const now = this.now().getTime();
      r.suspectedAt ??= now;
      if (now - r.suspectedAt < STOP_CONFIRM_MS) continue;
      this.actions++;
      r.stop = signal;
      r.handle.cancel();
      this.log("info", "stopping run by human request", { runId, signal });
    }
  }

  /** 人が止めた run を終える。閉じた issue なら停止を作らない。ラベルなら、回答で続けられる停止にする。 */
  private async stopByHuman(issue: Pick<Issue, "id">, state: RunStateFile, signal: StopSignal, seen: Pick<StopInput, "lastReview" | "error"> = {}): Promise<void> {
    const { runId } = state;
    if (signal === "closed") {
      this.finishRun(state, null);
      this.retryQueue.delete(runId);
      this.actions++;
      this.log("info", "issue is closed; run ended", { runId });
      await this.applyLabel(runId);
      return;
    }
    const L = this.cfg.labels;
    const why = signal === "needsHuman" ? t(`\`${L.needsHuman}\` が付けられた`, `\`${L.needsHuman}\` was added`) : t(`\`${L.running}\` が外された`, `\`${L.running}\` was removed`);
    const unpushed = await this.pushWork(state, seen.error);
    await this.recordStop(issue, runId, {
      kind: "needs_human",
      resumable: true,
      message: t(`${why}ため、実行を止めました。\`resume\` で回答すると続けられます。${unpushed}`, `Stopped the run because ${why}. Reply with \`resume\` to continue.${unpushed}`),
      ...seen,
    });
  }

  /**
   * `resume` で続けられる停止を記録する前に、作業ブランチを push する。
   * 中断された sandbox は push しない。残したままだと、`ai:ready` の付け直しで作業ブランチから外れ、人が push すると履歴が分かれて取り込めなくなる。
   * cause は停止の原因。push してはいけない、または試しても待つだけの原因なら、push しない。
   * 戻り値は停止の文に足す案内（push できれば空）。
   */
  private async pushWork({ runId, branch }: RunStateFile, cause?: Error | { code: string } | null): Promise<string> {
    let why: string;
    if (cause instanceof GitTimeoutError) {
      why = t("直前の git が時間切れになったので、作業ブランチを push していません。", "The working branch was not pushed, because the preceding git command timed out.");
    } else if (cause && "code" in cause && cause.code === TOKEN_IN_COMMIT) {
      why = t("認証情報が見つかったので、作業ブランチを push していません。", "The working branch was not pushed, because credentials were found.");
    } else {
      try {
        await this.d.git.push(workDir(this.cfg.runsRoot, runId), branch, STOP_PUSH_TIMEOUT_MS);
        return "";
      } catch (e) {
        why = t(`作業ブランチを push できませんでした: ${(e as Error).message}`, `Could not push the working branch: ${(e as Error).message}`);
      }
    }
    return this.unpushedNote(runId, why);
  }

  /** push していないときに、停止の文に足す案内 */
  private unpushedNote(runId: string, why: string): string {
    return t(`\n${why}\n\`${runId}/work\` に、push していないコミットが残っていることがあります。\`${this.cfg.labels.ready}\` を付け直すとリモートの作業ブランチの内容から始めるので、そのコミットは作業ブランチから外れ、書きかけの変更は捨てます。`, `\n${why}\nCommits that were not pushed may remain in \`${runId}/work\`. Adding \`${this.cfg.labels.ready}\` again starts from the contents of the remote working branch, so those commits are left out of the working branch and unfinished changes are discarded.`);
  }

  private async handleExit(issue: Issue, exit: RunExit, stop?: StopSignal): Promise<void> {
    const { runId } = exit;
    const { status, unreadable } = this.checkStatus(runId);
    const code = exit.exitCode ?? -1;
    // status.json が最終状態を示していればそれを正とし、無ければ終了コードで判定する
    const kind: RunState = exit.stalled
      ? "failed"
      : status && status.state !== "running"
        ? status.state
        : stateFromExitCode(code);
    const result = t(`実行は終了しています（結果: ${kind}${status?.pr ? `、PR: ${status.pr.url}` : ""}）。`, `The run has finished (result: ${kind}${status?.pr ? `, PR: ${status.pr.url}` : ""}). `);
    const loaded = await this.loadStateOrStop(issue, runId, result);
    if (!loaded) return;
    const { state } = loaded;
    if (!state) {
      await this.recordStop(issue, runId, { kind: "needs_human", resumable: false, message: t(`実行中に \`state.json\` が無くなりました。${result}`, `\`state.json\` disappeared during the run. ${result}`) });
      return;
    }
    // 止めた sandbox が status.json を書いていても、実行の結果ではない
    if (exit.startError) {
      if (stop) await this.stopByHuman(issue, state, stop);
      else await this.startFailed(issue, state, exit.startError);
      return;
    }

    // 結果も、push してはいけない失敗かも分からないので、終了コードでは決めない。閉じた issue は停止を作らずに終える
    if (unreadable) {
      if (stop === "closed") {
        this.log("error", "status is unreadable", { runId, error: unreadable.message });
        await this.stopByHuman(issue, state, stop);
      } else {
        await this.stopUnreadableStatus(issue, runId, unreadable, exit.stalled ? t("無応答のため実行を打ち切りました。", "The run was terminated because it stopped responding. ") : "");
      }
      return;
    }
    const seen = { lastReview: status?.lastReview ?? null, error: status?.error ?? null };

    // 終わるのと重なったら、出来上がった PR と、人への質問や指摘は失わない。閉じた issue では、PR だけを優先する
    if (stop && kind !== "succeeded" && (stop === "closed" || (kind !== "blocked" && kind !== "loop_exceeded"))) {
      await this.stopByHuman(issue, state, stop, seen);
      return;
    }

    switch (kind) {
      case "succeeded": {
        this.finishRun(
          state,
          this.cfg.labels.review,
          status?.pr
            ? t(`実装が完了し、PRを作成しました。レビューをお願いします: ${status.pr.url}`, `The implementation is complete and a PR was created. Please review it: ${status.pr.url}`)
            : t(`実装が完了しました（PR URLが取得できていません。ブランチ \`${state.branch}\` を確認してください）。`, `The implementation is complete (could not get the PR URL; check branch \`${state.branch}\`).`),
          status?.pr ?? null,
        );
        this.log("info", "run succeeded", { runId, pr: status?.pr?.url ?? null });
        await this.applyLabel(runId);
        await this.completions.run(runId);
        break;
      }
      case "loop_exceeded": {
        const rv = status?.lastReview;
        await this.recordStop(issue, runId, {
          kind: "loop_exceeded",
          resumable: true,
          message: [
            t(`レビューループの上限（${this.cfg.maxLoops}回）に達しました。人の判断が必要です。`, `Reached the review loop limit (${this.cfg.maxLoops}). A human decision is needed.`),
            rv ? t(`- 最後のレビュー: ${rv.verdict} / 未解消の指摘 ${rv.openFindings}件\n- 要約: ${rv.summary}`, `- Last review: ${rv.verdict} / unresolved findings: ${rv.openFindings}\n- Summary: ${rv.summary}`) : "",
            t(`- ブランチ: \`${state.branch}\``, `- Branch: \`${state.branch}\``),
            status?.pr ? `- PR: ${status.pr.url}` : "",
          ]
            .filter(Boolean)
            .join("\n"),
          ...seen,
        });
        break;
      }
      case "blocked": {
        await this.stopBlocked(issue, state, status?.blockers ?? [], seen);
        break;
      }
      case "cancelled": {
        const unpushed = await this.pushWork(state, seen.error);
        await this.recordStop(issue, runId, { kind: "needs_human", resumable: true, message: t(`実行が中断されました。${unpushed}`, `The run was interrupted.${unpushed}`), ...seen });
        break;
      }
      default: {
        // failed
        const retryable = exit.stalled || isRetryable(code, status);
        if (retryable && this.scheduleRetry(state, "run failed")) break;
        const why = exit.stalled ? t("無応答のため停止しました", "Stopped because it stopped responding") : (status?.error?.message ?? t(`終了コード ${code}`, `exit code ${code}`));
        const unpushed = await this.pushWork(state, seen.error);
        await this.recordStop(issue, runId, {
          kind: "failed",
          resumable: true,
          message: t(`実行に失敗しました（再試行 ${state.retries}回後）: ${why}\nログ: \`${join(outDir(this.cfg.runsRoot, runId), "cli.log")}\`${unpushed}`, `The run failed (after ${state.retries} retries): ${why}\nLog: \`${join(outDir(this.cfg.runsRoot, runId), "cli.log")}\`${unpushed}`),
          ...seen,
        });
      }
    }
  }

  private checkStatus(runId: string): { status: Status | null; unreadable: StatusUnreadableError | null } {
    try {
      return { status: loadStatus(outDir(this.cfg.runsRoot, runId)), unreadable: null };
    } catch (e) {
      if (!(e instanceof StatusUnreadableError)) throw e;
      return { status: null, unreadable: e };
    }
  }

  /** status.json を読めない run を止める。質問や PR は status.json に残るので、push も再試行もせずに人に渡す */
  private async stopUnreadableStatus(issue: Pick<Issue, "id">, runId: string, error: StatusUnreadableError, note = ""): Promise<void> {
    this.log("error", "status is unreadable", { runId, error: error.message });
    const unpushed = this.unpushedNote(runId, t("実行の結果を確かめられないので、作業ブランチを push していません。", "The working branch was not pushed, because the result of the run cannot be determined."));
    await this.recordStop(issue, runId, {
      kind: "needs_human",
      resumable: true,
      message: [
        t(`${note}\`status.json\` を読めないため、処理を止めました。質問や PR があれば、このファイルで確かめてください（\`resume\` すると \`status.prev.json\` に移ります）。`, `${note}Stopped because \`status.json\` cannot be read. If there are questions or a PR, check this file (\`resume\` moves it to \`status.prev.json\`).`),
        t(`- ファイル: \`${error.path}\``, `- File: \`${error.path}\``),
        t(`- 理由: ${error.reason}`, `- Reason: ${error.reason}`),
        t(`${CHECK_SNPA_VERSIONS}版をそろえてから、\`resume\` で回答すると続けられます。${unpushed}`, `${CHECK_SNPA_VERSIONS} After matching the versions, reply with \`resume\` to continue.${unpushed}`),
      ].join("\n"),
    });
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
      if (this.denied || this.stopping) return;
      if (at > this.now().getTime() || this.orphans.has(runId)) continue;
      // 終わっている run の結果を扱うのに、sandbox の枠は要らない
      try {
        if (await this.handleLeftResult(runId)) continue;
      } catch (e) {
        this.retryQueue.set(runId, this.now().getTime() + this.cfg.retryBackoffMs);
        this.log("error", "retry could not be processed; will try again", { runId, error: (e as Error).message });
        continue;
      }
      if (this.running.size >= this.cfg.concurrency) continue;
      const release = this.reserveSlot();
      if (!release) continue;
      // 1 件の失敗で他の run を止めない。キューから外すのは、起動・終了・停止のいずれかが済んでから
      try {
        await this.startRetry(runId, release);
      } catch (e) {
        this.retryQueue.set(runId, this.now().getTime() + this.cfg.retryBackoffMs);
        this.log("error", "retry could not be processed; will try again", { runId, error: (e as Error).message });
      } finally {
        if (!this.running.has(runId)) release();
      }
    }
  }

  /**
   * 前のオーケストレーターが扱う前に止まった結果が残っていれば、sandbox を起動せずに扱う。扱う結果が無ければ false。
   * 中断（cancelled）は結果ではないので、起動し直す。
   */
  private async handleLeftResult(runId: string): Promise<boolean> {
    const state = this.loadStateOrNull(runId);
    if (state?.status !== "running") return false;
    const { status } = this.checkStatus(runId);
    if (!status || status.state === "running" || status.state === "cancelled") return false;
    let issue: Issue;
    try {
      issue = await this.d.tracker.getIssue(state.issueId);
    } catch (e) {
      this.retryQueue.set(runId, this.now().getTime() + this.cfg.retryBackoffMs);
      this.log("error", "failed to get issue; will try again", { runId, error: (e as Error).message });
      return true;
    }
    try {
      // pendingLabel が残っていれば、ラベルは更新漏れなので、人の操作とはみなさない
      const signal = this.stopSignal(issue);
      const stop = signal && (signal === "closed" || !state.pendingLabel) ? signal : undefined;
      this.retryQueue.delete(runId); // 扱った結果、再試行になれば積み直される
      this.actions++;
      this.log("info", "handling result of finished run", { runId, state: status.state });
      await this.handleExit(issue, { runId, exitCode: status.exitCode, signal: null, stalled: false, cancelledByUs: false }, stop);
    } catch (e) {
      // 再試行を予約済みなら、そちらに任せる
      if (!this.retryQueue.has(runId)) this.retryQueue.set(runId, this.now().getTime() + this.cfg.retryBackoffMs);
      this.log("error", "failed to handle exit; will try again", { runId, error: (e as Error).message });
    }
    return true;
  }

  private async startRetry(runId: string, release: () => void): Promise<void> {
    // キューに積むのは issue-<N> の run だけなので、issue は runId から分かる
    const issueId = issueIdFrom(runId) ?? runId;
    const loaded = await this.loadStateOrStop({ id: issueId }, runId);
    if (!loaded) return;
    const { state } = loaded;
    let issue: Issue;
    try {
      issue = await this.d.tracker.getIssue(state?.issueId ?? issueId);
    } catch (e) {
      // GitHub につながらない間に retries を使い切らないよう、数えずに待つ
      this.retryQueue.set(runId, this.now().getTime() + this.cfg.retryBackoffMs);
      this.log("error", "failed to get issue; will try again", { runId, error: (e as Error).message });
      return;
    }
    if (!state) {
      await this.retryWithoutState(issue, runId);
      return;
    }
    try {
      // pendingLabel が残っていれば、ラベルは再開した後の更新漏れなので、人の操作とはみなさない
      const signal = this.stopSignal(issue);
      // 再起動後の復旧。起動の準備で status.json は退避されるので、その前に確かめる
      if (signal !== "closed" && state.status === "running") {
        const { unreadable } = this.checkStatus(runId);
        if (unreadable) {
          await this.stopUnreadableStatus(issue, runId, unreadable);
          return;
        }
      }
      if (signal && (signal === "closed" || !state.pendingLabel)) {
        await this.stopByHuman(issue, state, signal);
        return;
      }
      await this.d.git.syncBranch(workDir(this.cfg.runsRoot, runId), state.branch);
      this.prepareRun(state, issue, "continue");
      saveState(this.cfg.runsRoot, state);
    } catch (e) {
      await this.startFailed({ id: state.issueId }, state, e as Error);
      return;
    }
    await this.launch(issue, state, "resume", release);
  }

  /** 再開を待つ間に state.json が無くなった run を扱う。人が issue を閉じたか、やり直そうとしていれば、停止を作らない。 */
  private async retryWithoutState(issue: Issue, runId: string): Promise<void> {
    const L = this.cfg.labels;
    if (issue.state !== "open") {
      await this.moveTo(issue.id, null); // 失敗したら、キューに残して次の機会にやり直す
      this.pendingLabels.delete(runId);
      this.retryQueue.delete(runId);
      this.actions++;
      this.log("info", "issue is closed; run ended", { runId });
      return;
    }
    // ラベルを反映できていなければ、ai:ready は外し損ねたものかもしれない。ai:blocked があると、dispatchReady は着手しない
    if (issue.labels.includes(L.ready) && !issue.labels.includes(L.blocked) && !this.pendingLabels.has(runId)) {
      this.retryQueue.delete(runId);
      return;
    }
    await this.recordStop(issue, runId, { kind: "needs_human", resumable: false, message: t("再開を待つ間に `state.json` が無くなりました。", "`state.json` disappeared while waiting to resume.") });
  }

  /** 起動の失敗も 1 回の再試行として数える。上限に達していれば停止にする。 */
  private async startFailed(issue: Pick<Issue, "id">, state: RunStateFile, e: Error): Promise<void> {
    const { runId } = state;
    this.log("error", "run failed to start", { runId, error: e.message });
    if (this.scheduleRetry(state, "run failed to start")) return;
    const unpushed = await this.pushWork(state, e);
    await this.recordStop(issue, runId, {
      kind: "needs_human",
      resumable: true,
      message: t(`sandbox を起動できませんでした（再試行 ${state.retries}回後）: ${e.message}${unpushed}`, `Could not start the sandbox (after ${state.retries} retries): ${e.message}${unpushed}`),
    });
  }

  /* --------------------------- 停止の記録 --------------------------- */

  /**
   * run を止め、人の対応を待つ。例外は投げない。
   * stops/ → state.json → ラベル の順に行う。state を先に waiting_human にするので、
   * ラベルの更新に失敗しても再起動時に run は再開されない。
   */
  private async recordStop(issue: Pick<Issue, "id">, runId: string, s: StopInput): Promise<Stop | null> {
    this.actions++;
    this.retryQueue.delete(runId);
    this.unreadableRuns.delete(runId);
    this.replyRetries.delete(runId);
    this.prepareRetries.delete(runId);
    this.htmlRetries.delete(runId);
    this.completions.cancelReady(runId);
    this.hooks.cancel(runId);

    let stop: Stop | null = null;
    let created = false;
    try {
      stop = s.resumable ? null : this.sameOpenStop(runId, s.message);
      if (!stop) {
        stop = writeStop(this.dir(runId), {
          runId,
          createdAt: this.now().toISOString(),
          kind: s.kind,
          message: s.message,
          allowedActions: s.resumable ? ["resume", "abort"] : ["abort"],
          blockers: s.blockers,
          lastReview: s.lastReview,
          error: s.error,
        });
        created = true;
      }
    } catch (e) {
      this.log("error", "failed to record stop", { runId, message: s.message, error: (e as Error).message });
    }

    // 停止が無いと回答できず、回答待ちの ai:blocked では ai:ready の付け直しも効かない
    const pending = { label: stop ? this.stopLabel(s.kind) : this.cfg.labels.needsHuman, since: this.now().toISOString() };
    this.pendingLabels.set(runId, { issueId: issue.id, ...pending });
    this.updateState(runId, (state) => {
      Object.assign(state, s.patch);
      state.status = stop ? "waiting_human" : "done"; // 記録できなければ回答を受け取れない。ai:ready の付け直しだけを待つ
      if (stop) state.currentStopId = stop.stopId;
      state.pendingLabel = pending;
      this.completions.cancelReady(runId, state); // 着手の保存に失敗すると、前の完了の分が state にだけ残っている
      this.hooks.cancel(runId, state);
      state.instructions = undefined;
    });
    if (created) {
      this.supersedeOlderStops(runId, stop!.stopId);
      this.emit(runId, { type: "stop_recorded", stopId: stop!.stopId, kind: s.kind });
    }
    this.log("warn", "stopped; waiting for human", { runId, kind: s.kind, stopId: stop?.stopId, message: s.message });

    await this.applyLabel(runId);
    if (created) {
      const body = t(`処理が止まり、人の対応を待っています（種類: \`${s.kind}\`）。\n内容: \`${runId}/stops/${stop!.stopId}.json\`（オーケストレーターの \`runsRoot\` からの相対パス）`, `Processing stopped and is waiting for a human (kind: \`${s.kind}\`).\nDetails: \`${runId}/stops/${stop!.stopId}.json\` (relative to the orchestrator's \`runsRoot\`)`);
      // 権限が無ければコメントもできないので、起動し直した後に投稿する
      if (this.denied) {
        this.updateState(runId, (state) => {
          state.completion = newCompletion(this.now(), { comment: body });
          this.completions.load(state);
        });
      }
      else await this.comment(issue.id, body);
    }
    return stop;
  }

  private stopLabel(kind: StopKind): string {
    const L = this.cfg.labels;
    return { blocked: L.blocked, loop_exceeded: L.loopExceeded, failed: L.failed, needs_human: L.needsHuman }[kind];
  }

  /** 同じ理由の未解決の停止。着手処理中の停止が、tick や再起動のたびに増えないようにするため。 */
  private sameOpenStop(runId: string, message: string): Stop | null {
    const last = readStops(this.dir(runId)).at(-1);
    if (!last || last.closed || !last.stop.ok) return null;
    const { value } = last.stop;
    return value.message === message && !value.allowedActions.includes("resume") ? value : null;
  }

  /** 有効な停止は最後の 1 件だけ。それより前の未解決の停止を閉じる。 */
  private supersedeOlderStops(runId: string, latest: string): void {
    try {
      for (const s of readStops(this.dir(runId))) {
        if (s.closed || s.stopId === latest) continue;
        writeClosed(this.dir(runId), { stopId: s.stopId, closedAt: this.now().toISOString(), reason: "superseded" });
      }
    } catch (e) {
      this.log("error", "failed to close older stops", { runId, error: (e as Error).message });
    }
  }

  /** ブロッカーで止め、回答案を列に積む。回答案を作れなくても、人は質問を見て回答できる。 */
  private async stopBlocked(
    issue: Issue,
    state: RunStateFile,
    blockers: Blocker[],
    seen: Pick<StopInput, "lastReview" | "error">,
  ): Promise<void> {
    const { runId } = state;
    if (!blockers.length) {
      await this.recordStop(issue, runId, {
        kind: "needs_human",
        resumable: true,
        message: t("sandbox が blocked を返しましたが、ブロッカーの内容がありません。", "The sandbox returned blocked, but there are no questions."),
        ...seen,
      });
      return;
    }
    const round = state.round + 1;
    const limited = round > this.cfg.maxProposalRounds;
    if (limited) this.emit(runId, { type: "proposal_round_limit", round });
    const stop = await this.recordStop(issue, runId, {
      kind: "blocked",
      resumable: true,
      message: limited
        ? t(`不明点があり、進められません。回答案の作成が上限（${this.cfg.maxProposalRounds}回）に達したため、回答案はありません。`, `There are unclear points, so work cannot continue. The limit for drafting answers (${this.cfg.maxProposalRounds}) was reached, so there is no draft answer.`)
        : t("不明点があり、進められません。", "There are unclear points, so work cannot continue."),
      blockers,
      ...seen,
      patch: { round },
    });
    // 終了するときは作らない。起動し直した後に checkRecoveredStops が作る
    if (stop && !limited && !this.denied) this.enqueueDraft(issue, { ...state, round }, stop);
  }

  /** 回答案を作る列に積む。同じ停止が作成中か順番待ちなら、何もしない。tick は作り終わるのを待たない */
  private enqueueDraft(issue: Issue, { runId, round, specPath }: RunStateFile, stop: Stop): void {
    if (this.stopping || this.drafts.has(stop.uid)) return;
    this.drafts.set(stop.uid, { issue, runId, round, specPath, stop });
    this.drafting ??= this.runDrafts();
  }

  private async runDrafts(): Promise<void> {
    // 処理の間に積まれた分も、続けて作る
    for (const [uid, job] of this.drafts) {
      if (this.stopping || this.denied) break;
      try {
        await this.draftAnswers(job);
      } catch (e) {
        this.log("error", "failed to draft answers", { runId: job.runId, stopId: job.stop.stopId, error: (e as Error).message });
      }
      this.drafts.delete(uid);
    }
    this.drafts.clear();
    this.drafting = null;
  }

  /** この停止が、まだ回答を待っているか。同じ番号でも別の停止に替わっていれば false */
  private isUnresolved(runId: string, { stopId, uid }: Stop): boolean {
    const last = readStops(this.dir(runId)).at(-1);
    if (!last || last.closed || !last.stop.ok || last.stop.value.uid !== uid) return false;
    // closed.json を書けなくても、state で確定していれば解決済み
    return this.loadStateOrNull(runId)?.lastClosed?.stopId !== stopId;
  }

  /** 回答案を作って書く。作る前か書く前に停止が解決していれば、何もしない */
  private async draftAnswers({ issue, runId, round, specPath, stop }: DraftJob): Promise<void> {
    const { stopId } = stop;
    if (!this.isUnresolved(runId, stop)) return;
    /** 作った結果を使わないか。解決した run のファイルは消されていることもあるので、イベントも書かない */
    const discarded = () => this.stopping || !this.isUnresolved(runId, stop);
    try {
      const expiresAt = new Date(this.now().getTime() + (this.cfg.proposer?.timeoutMs ?? PROPOSER_TIMEOUT_MS)).toISOString();
      this.emit(runId, { type: "draft_started", stopId, round, expiresAt });
      this.log("info", "drafting answers", { runId, stopId });
      const specFile = resolveSpecFile(workDir(this.cfg.runsRoot, runId), specPath);
      if (!specFile) throw new Error(SPEC_OUTSIDE);
      const specText = existsSync(specFile) ? readFileSync(specFile, "utf8") : null;
      // 再試行や再起動の後は、着手した後に編集された本文が届く。仕様は specText で渡るので、見えない文がありうる本文は渡さない。表示結果は、点検の有無によらず渡さない
      const body = findUnseen(issue.body, issue.bodyHtml) ? "" : issueSpecText(issue.body);
      const proposals = await this.d.proposer.propose({ issue: { ...issue, body, bodyHtml: undefined }, blockers: stop.blockers, specText }, this.draftAbort.signal);
      if (discarded()) return;
      writeDraft(this.dir(runId), { stopId, createdAt: this.now().toISOString(), proposals });
      this.emit(runId, { type: "draft_written", stopId, round });
      this.log("info", "drafted answers", { runId, stopId });
    } catch (e) {
      // 終了で中断したものは失敗にしない。次の起動で作り直す
      if (discarded()) return;
      const message = (e as Error).message;
      this.log("error", "failed to draft answers", { runId, stopId, error: message });
      this.emit(runId, { type: "draft_failed", stopId, message });
    }
  }

  /* -------------------------- 回答の取り込み -------------------------- */

  /** replies/ の未処理の回答を検証し、適用または却下する */
  private async processReplies(): Promise<void> {
    for (const runId of listRunIds(this.cfg.runsRoot)) {
      if (this.denied) return;
      if (this.unrecovered.has(runId)) continue;
      try {
        await this.processRunReplies(runId);
      } catch (e) {
        this.log("error", "failed to process replies; will try again", { runId, error: (e as Error).message });
      }
    }
  }

  private async processRunReplies(runId: string): Promise<void> {
    const dir = this.dir(runId);
    const replies = readReplies(dir);
    const processed = new Set(readReceipts(dir).map((r) => r.replyId));
    let last = readStops(dir).at(-1);
    if (replies.every((r) => processed.has(r.replyId)) && (!last || last.closed)) return;

    let state: RunStateFile | null = null;
    let unreadable: StateUnreadableError | null = null;
    try {
      state = loadState(this.cfg.runsRoot, runId);
    } catch (e) {
      if (!(e instanceof StateUnreadableError)) throw e;
      unreadable = e;
    }
    // 確定した後に記録できていないものがあれば先に補う。同じ回答をもう一度適用しないため
    if (state && !this.settleClosed(state)) return;
    this.closeAccepted(runId);

    const issue = { id: state?.issueId ?? issueIdFrom(runId)! };
    const active = this.running.has(runId) || this.retryQueue.has(runId) || this.orphans.has(runId);
    last = readStops(dir).at(-1);
    if (last && !last.closed && !last.stop.ok && !active) {
      await this.recordStop(issue, runId, {
        kind: "needs_human",
        resumable: state !== null,
        message: t(`停止の記録 ${last.stopId} を読めないため、停止を作り直しました。元のファイルは残しています。\n理由: ${last.stop.error}`, `The stop record ${last.stopId} cannot be read, so the stop was recreated. The original file is kept.\nReason: ${last.stop.error}`),
      });
      return; // 届いている回答は、次の tick で解決済みの停止への回答として却下する
    }

    const input = { runId, stops: readStops(dir), replies, receipts: readReceipts(dir) };
    let judged = judgeReplies(input);
    if (judged.unchecked.length && !active) {
      const reflected = await this.findReflected(judged.unchecked, state);
      if (reflected !== undefined) judged = judgeReplies({ ...input, reflected });
    }
    const { apply, reject, displaced } = judged;
    for (const r of reject) this.rejectReply(runId, r);
    if (!apply || active) return;
    if (apply.reply.action === "abort") {
      await this.applyAbort(issue.id, runId, apply, state);
    } else if (unreadable) {
      await this.stopUnreadable(issue, runId, unreadable);
    } else if (!state) {
      await this.recordStop(issue, runId, { kind: "needs_human", resumable: false, message: t("`state.json` が無いため、再開できません。", "Cannot resume because there is no `state.json`.") });
    } else {
      await this.applyResume(apply, state, displaced);
    }
  }

  /** 仕様への反映コミットがリモートにある回答の replyId。無ければ null、確認できなければ undefined。 */
  private async findReflected(replies: AcceptableReply[], state: RunStateFile | null): Promise<string | null | undefined> {
    if (!state) return null; // state が無ければ再開できないので、二重に追記することもない
    try {
      for (const r of [...replies].reverse()) {
        const key = replyKey(r);
        if (!this.reflectedReplies.has(key)) {
          if (!(await this.d.git.findRemoteReplyCommit(workDir(this.cfg.runsRoot, state.runId), state.branch, key))) continue;
          this.reflectedReplies.add(key);
        }
        return r.replyId;
      }
      return null;
    } catch (e) {
      this.log("error", "failed to check reflected replies; will try again", { runId: state.runId, error: (e as Error).message });
      return undefined;
    }
  }

  private rejectReply(runId: string, r: RejectedReply): void {
    writeReceipt(this.dir(runId), { ...r, processedAt: this.now().toISOString(), result: "rejected" });
    this.actions++;
    this.emit(runId, { type: "reply_rejected", ...r });
    this.log("warn", "reply rejected", { runId, ...r });
  }

  private async applyAbort(issueId: string, runId: string, { replyId, reply, stop }: AcceptableReply, state: RunStateFile | null): Promise<void> {
    await this.endRun(issueId, runId, { stopId: stop.stopId, reason: "aborted", replyId }, state);
    this.emit(runId, { type: "reply_accepted", replyId, stopId: stop.stopId, action: "abort", repliedBy: reply.repliedBy });
    this.log("info", "run aborted", { runId, replyId });
    await this.applyLabel(runId);
  }

  /** issue が閉じられたので、未解決の停止を閉じて run を終える。届いている回答は、解決済みの停止への回答として却下される。 */
  private async closeForIssue(issueId: string, runId: string, stopId: string, state: RunStateFile | null): Promise<void> {
    await this.endRun(issueId, runId, { stopId, reason: "issue_closed" }, state);
    this.log("info", "issue is closed; closed stop", { runId, stopId });
    await this.applyLabel(runId);
  }

  /** 停止を解決済みにして run を終える。state があれば、ラベルは続けて applyLabel で外す。 */
  private async endRun(issueId: string, runId: string, closed: Closed, state: RunStateFile | null): Promise<void> {
    if (state) {
      state.lastClosed = closed;
      this.finishRun(state, null); // 確定点
      this.settleClosed(state);
    } else {
      // 確定点になる state が無いので、ラベルを外せてから記録する。失敗したら次の tick で最初からやり直す
      await this.moveTo(issueId, null);
      this.pendingLabels.delete(runId);
      this.unreadableRuns.delete(runId);
      this.writeClosing(runId, closed);
    }
    this.replyRetries.delete(runId);
    this.actions++;
  }

  /** displaced: この回答の代わりに却下する、より新しい回答（judgeReplies） */
  private async applyResume(accepted: AcceptableReply, state: RunStateFile, displaced: RejectedReply | null): Promise<void> {
    const { replyId, reply, stop } = accepted;
    const { runId } = state;
    if (this.running.size >= this.cfg.concurrency) return; // 空きが出るまで未処理のまま残す
    const retry = this.replyRetries.get(runId);
    if (retry?.replyId === replyId && retry.at > this.now().getTime()) return;
    const release = this.reserveSlot();
    if (!release) return; // 上と同じく、未処理のまま残す
    try {
      await this.resumeWithReply(accepted, state, displaced, retry, release);
    } finally {
      if (!this.running.has(runId)) release();
    }
  }

  private async resumeWithReply(
    accepted: AcceptableReply,
    state: RunStateFile,
    displaced: RejectedReply | null,
    retry: { replyId: string; failures: number } | undefined,
    release: () => void,
  ): Promise<void> {
    const { replyId, reply, stop } = accepted;
    const { runId } = state;

    const blocked = stop.kind === "blocked";
    const wd = workDir(this.cfg.runsRoot, runId);
    const issue = await this.d.tracker.getIssue(state.issueId); // 確認できなければ未処理のまま残す
    if (issue.state !== "open") {
      await this.closeForIssue(issue.id, runId, stop.stopId, state);
      return;
    }
    let sha: string;
    try {
      if (blocked) {
        sha = await this.reflectAnswers(accepted, state);
      } else {
        await this.d.git.syncBranch(wd, state.branch); // 人が push した変更を取り込む
        sha = await this.d.git.headSha(wd);
      }
    } catch (e) {
      const error = (e as Error).message;
      const failures = (retry?.replyId === replyId ? retry.failures : 0) + 1;
      const reason =
        e instanceof UnusableReplyError ? error : failures > this.cfg.maxRetries ? await this.giveUpReply(accepted, state, failures, error) : null;
      if (reason) {
        this.replyRetries.delete(runId);
        this.rejectReply(runId, { replyId, stopId: stop.stopId, reason });
        return;
      }
      const wait = this.cfg.retryBackoffMs * 2 ** Math.min(failures - 1, this.cfg.maxRetries);
      this.replyRetries.set(runId, { replyId, failures, at: this.now().getTime() + wait });
      this.log("error", "failed to apply reply; will try again", { runId, replyId, failures, wait, error });
      return;
    }
    this.replyRetries.delete(runId);

    const specCommit = sha.slice(0, 12);
    const next: RunStateFile = { ...state, instructions: reply.instructions, lastClosed: { stopId: stop.stopId, reason: "resumed", replyId } };
    if (blocked) {
      const added = reply.answers.map((a) => ({ blockerId: a.blockerId, answer: a.answer.trim(), approvedBy: reply.repliedBy, specCommit }));
      next.resolutions = [...state.resolutions, ...added];
    } else {
      next.retries = 0;
      next.round = 0;
    }
    this.prepareRun(next, issue, blocked ? "continue" : "restart");
    saveState(this.cfg.runsRoot, next); // 確定点
    if (this.settleClosed(next) && displaced) this.rejectReply(runId, displaced);
    this.emit(runId, { type: "reply_accepted", replyId, stopId: stop.stopId, action: "resume", repliedBy: reply.repliedBy });
    this.emit(runId, { type: "resumed", fromSha: specCommit });
    await this.launch(issue, next, "resume", release);
  }

  /**
   * 反映のやり直しが上限に達した回答の後始末をし、却下の理由を返す。
   * 反映コミットがリモートにある、またはリモートを確認できない間は却下できないので null（やり直しを続ける）。
   */
  private async giveUpReply(accepted: AcceptableReply, state: RunStateFile, failures: number, error: string): Promise<string | null> {
    const { git } = this.d;
    const { runId, branch } = state;
    const wd = workDir(this.cfg.runsRoot, runId);
    try {
      if (await git.findRemoteReplyCommit(wd, branch, replyKey(accepted))) return null;
    } catch (e) {
      this.log("error", "cannot confirm whether reply is reflected", { runId, replyId: accepted.replyId, error: (e as Error).message });
      return null;
    }
    let diverged = false;
    try {
      if (accepted.stop.kind === "blocked") await this.discardLeftovers(accepted, state);
      diverged = await git.isDiverged(wd, branch);
    } catch (e) {
      this.log("error", "failed to clean up workspace of rejected reply", { runId, replyId: accepted.replyId, error: (e as Error).message });
    }
    return [
      t(`回答を反映できませんでした（${failures}回失敗）。原因を直してから、回答を書き直してください。`, `Could not reflect the reply (failed ${failures} times). Fix the cause, then write the reply again.`),
      diverged ? t(`リモートのブランチ \`${branch}\` と \`${wd}\` のコミットが分岐しているため、取り込めません。どちらかに揃えてください。`, `The remote branch \`${branch}\` and the commits in \`${wd}\` have diverged, so they cannot be merged. Make them match.`) : "",
      t(`最後のエラー: ${error}`, `Last error: ${error}`),
    ]
      .filter(Boolean)
      .join("\n");
  }

  /** この停止への回答の反映が途中で残したものを捨てる */
  private async discardLeftovers({ stop }: AcceptableReply, state: RunStateFile): Promise<void> {
    const wd = workDir(this.cfg.runsRoot, state.runId);
    const file = resolveSpecFile(wd, state.specPath);
    if (file) await this.d.git.discardReplyLeftovers(wd, state.branch, stop.uid, repoPath(wd, file));
  }

  /**
   * ブロッカーへの回答を仕様に追記して push し、そのコミットを返す。
   * 途中で落ちた後にやり直しても二重に追記しないよう、コミットに Reply-Key を付けて見分ける。
   */
  private async reflectAnswers(accepted: AcceptableReply, state: RunStateFile): Promise<string> {
    const { git } = this.d;
    const { reply, stop } = accepted;
    const wd = workDir(this.cfg.runsRoot, state.runId);
    const key = replyKey(accepted);
    await this.discardLeftovers(accepted, state);
    await git.syncBranch(wd, state.branch); // 人が push した変更を取り込む
    const done = await git.findReplyCommit(wd, key);
    if (done) return done;

    const specFile = resolveSpecFile(wd, state.specPath);
    if (!specFile) throw new UnusableReplyError(t(`${SPEC_OUTSIDE}作業ブランチを直してから、回答を書き直してください`, `${SPEC_OUTSIDE}Fix the working branch, then write the reply again`));
    const answers = new Map(reply.answers.map((a) => [a.blockerId, a.answer.trim()]));
    const items = stop.blockers.map((blocker) => ({ blocker, answer: answers.get(blocker.id)! }));
    mkdirSync(dirname(specFile), { recursive: true });
    appendFileSync(specFile, renderSpecAddendum({ issueNumber: state.issueNumber, approvedBy: reply.repliedBy, items }));
    const sha = await git.commit(
      wd,
      `docs(spec): resolve blockers for issue #${state.issueNumber}\n\nApproved-by: ${reply.repliedBy}\nAI-Proposed: true\nReply-Key: ${key}`,
      [repoPath(wd, specFile)],
    );
    await git.push(wd, state.branch);
    return sha;
  }

  /* ----------------------------- 共通 ----------------------------- */

  private dir(runId: string): string {
    return runDir(this.cfg.runsRoot, runId);
  }

  /**
   * run を終える state を保存する。ラベルは続けて applyLabel で、Draft の解除とコメントは completions.run で反映する。
   * comment を渡すのは完了したときだけ。hook が設定されていれば、その呼び出しも記録する（flushHooks で呼ぶ）。
   */
  private finishRun(state: RunStateFile, label: string | null, comment?: string, pr: Status["pr"] = null): void {
    state.status = "done";
    state.instructions = undefined;
    state.pendingLabel = { label, since: this.now().toISOString() };
    if (comment) {
      state.completion = newCompletion(this.now(), { comment, ready: pr?.number });
      state.reviewHook = this.cfg.hooks?.review ? newReviewHook(this.now(), pr) : undefined;
    }
    saveState(this.cfg.runsRoot, state);
    this.pendingLabels.set(state.runId, { issueId: state.issueId, ...state.pendingLabel });
    if (comment) {
      this.completions.load(state);
      this.hooks.load(state);
    }
  }

  /** 解決した停止の記録（receipts/ と closed.json）を、無ければ書く。 */
  private writeClosing(runId: string, { stopId, reason, replyId }: Closed): void {
    const at = this.now().toISOString();
    if (replyId) writeReceipt(this.dir(runId), { replyId, stopId, processedAt: at, result: "accepted" });
    writeClosed(this.dir(runId), { stopId, closedAt: at, reason, replyId });
  }

  /** 適用済みの回答（accepted の receipts/）があるのに未解決のままの停止を閉じる。state の無い abort の途中で落ちた場合など。 */
  private closeAccepted(runId: string): void {
    const dir = this.dir(runId);
    const open = new Set(readStops(dir).filter((s) => !s.closed).map((s) => s.stopId));
    if (!open.size) return;
    for (const { replyId, receipt } of readReceipts(dir)) {
      if (!receipt.ok || receipt.value.result !== "accepted" || !receipt.value.stopId || !open.has(receipt.value.stopId)) continue;
      const reply = readReplies(dir).find((r) => r.replyId === replyId)?.reply;
      const reason = reply?.ok && reply.value.action === "resume" ? "resumed" : "aborted";
      this.writeClosing(runId, { stopId: receipt.value.stopId, reason, replyId });
    }
  }

  /** state で確定済みの解決を記録する。書けなければ false（次の tick や再起動後にやり直す）。 */
  private settleClosed(state: RunStateFile): boolean {
    if (!state.lastClosed) return true;
    try {
      this.writeClosing(state.runId, state.lastClosed);
      return true;
    } catch (e) {
      this.log("error", "failed to record closed stop; will try again", { runId: state.runId, error: (e as Error).message });
      return false;
    }
  }

  /** 状態ラベルを1つに揃える（他の状態ラベルは外す）。null ならすべて外す */
  private async moveTo(issueId: string, target: string | null): Promise<void> {
    const remove = Object.values(this.cfg.labels).filter((l) => l !== target);
    try {
      await this.d.tracker.setLabels(issueId, { add: target ? [target] : [], remove });
    } catch (e) {
      if (e instanceof TrackerPermissionError) this.denyPermission(issueId, e);
      throw e;
    }
  }

  private denyPermission(issueId: string, e: Error): void {
    if (this.denied) return;
    this.denied = true;
    this.stopping = true; // ラベルを付けられないまま sandbox を起動しない
    const { owner, name } = this.cfg.repo;
    // 枠を渡されるのは `--all` のときだけ。止まるのは、このプロジェクトだけ
    const [action, command] = this.d.slots ? [t("このプロジェクトを止めます", "stopping this project"), "snpa start --all"] : [t("終了します", "exiting"), "snpa start"];
    logSentence(this.log,
      "error",
      t(`状態ラベルを変える権限がないため、${action}。トークンに Issues: Read and write の権限があるか、トークンの対象にリポジトリ ${owner}/${name} が入っているかを確かめ、直した後に ${command} を起動し直してください。`, `No permission to change the state labels, so ${action}. Check that the token has Issues: Read and write permission and that the repository ${owner}/${name} is included in the token's targets, then restart ${command} after fixing it.`),
      { issueId, error: e.message },
    );
    this.d.onPermissionDenied?.();
  }

  /** 反映できていない状態ラベルを反映する。失敗したら false を返し、次の tick（再起動後も含む）でやり直す。 */
  private async applyLabel(runId: string): Promise<boolean> {
    const p = this.pendingLabels.get(runId);
    if (!p) return true;
    if (this.denied) return false;
    try {
      await this.moveTo(p.issueId, p.label);
    } catch (e) {
      if (this.denied) return false; // 理由は denyPermission が出した
      this.log("error", "failed to update labels; will try again", { runId, label: p.label, error: (e as Error).message });
      return false;
    }
    this.clearPendingLabel(runId);
    return true;
  }

  /** 前回までに反映できなかった状態ラベルをやり直す */
  private async flushLabels(): Promise<void> {
    const L = this.cfg.labels;
    for (const [runId, p] of [...this.pendingLabels]) {
      if (this.denied) return;
      try {
        const issue = await this.d.tracker.getIssue(p.issueId);
        // 実行中と回答待ちは、残っている ready で仕切り直さない（dispatchReady の対象外）
        if (issue.labels.includes(L.ready) && p.label !== L.running && p.label !== L.blocked) {
          const at = await this.d.tracker.labeledAt(p.issueId, L.ready);
          if (!at) throw new Error(t(`${L.ready} が付いた時刻を取得できません`, `Cannot get the time ${L.ready} was added`));
          // ラベルを決めた後に付いた ready は、人の仕切り直し。それ以前のものは実行中などに付いたものなので、一緒に外す
          if (Date.parse(at) > Date.parse(p.since)) {
            await this.moveTo(p.issueId, L.ready); // 他の状態ラベルだけを外し、dispatchReady に任せる
            this.completions.cancelReady(runId);
            this.hooks.cancel(runId, undefined, t(`${L.ready} が付け直されたので`, `because ${L.ready} was added again`));
            this.clearPendingLabel(runId);
            continue;
          }
        }
      } catch (e) {
        if (this.denied) return;
        this.log("error", "failed to update labels; will try again", { runId, error: (e as Error).message });
        continue;
      }
      this.actions++;
      await this.applyLabel(runId);
    }
  }

  private clearPendingLabel(runId: string): void {
    this.pendingLabels.delete(runId);
    this.updateState(runId, (s) => {
      s.pendingLabel = undefined;
    });
  }

  private async flushCompletions(): Promise<void> {
    await this.completions.flush();
  }

  private async flushHooks(): Promise<void> {
    await this.hooks.flush();
  }

  /** 停止を issue にコメントする。失敗してもログに残すだけにする（内容は stops/ と state.json にある）。 */
  private async comment(issueId: string, body: string): Promise<void> {
    try {
      await this.d.tracker.addComment(issueId, body);
    } catch (e) {
      this.log("error", "failed to comment", { issueId, body, error: (e as Error).message });
    }
  }

  /** イベントを記録する。記録の失敗で処理を止めない。 */
  private emit(runId: string, event: { type: string } & Record<string, unknown>): void {
    try {
      this.events.emit(runId, event);
    } catch (e) {
      this.log("error", "failed to write event", { runId, type: event.type, error: (e as Error).message });
    }
  }

  /**
   * state を読む（無ければ state: null）。読めなければ停止として記録し、null を返す。
   * 壊れたファイルは人が直せるように、上書きせず残す。
   */
  private async loadStateOrStop(issue: Pick<Issue, "id">, runId: string, note = ""): Promise<{ state: RunStateFile | null } | null> {
    try {
      return { state: loadState(this.cfg.runsRoot, runId) };
    } catch (e) {
      if (!(e instanceof StateUnreadableError)) throw e;
      await this.stopUnreadable(issue, runId, e, note);
      return null;
    }
  }

  /** state を読む。無い・読めないなら null。 */
  private loadStateOrNull(runId: string): RunStateFile | null {
    try {
      return loadState(this.cfg.runsRoot, runId);
    } catch (e) {
      if (!(e instanceof StateUnreadableError)) throw e;
      return null;
    }
  }

  private async stopUnreadable(issue: Pick<Issue, "id">, runId: string, error: StateUnreadableError, note = ""): Promise<void> {
    this.log("error", "state is unreadable", { runId, error: error.message });
    await this.recordStop(issue, runId, {
      kind: "needs_human",
      resumable: false,
      message: [
        t(`run の状態ファイルを読めないため、処理を止めました。${note}`, `Stopped because the state file of the run cannot be read. ${note}`),
        t(`- ファイル: \`${error.path}\``, `- File: \`${error.path}\``),
        t(`- 理由: ${error.reason}`, `- Reason: ${error.reason}`),
        t(`ファイルを修復して \`${this.cfg.labels.ready}\` を付け直すと続きから再開します。修復できなければ別の場所に移すと新規として始まります（承認済みの回答は引き継がれません）。`, `Repair the file and add \`${this.cfg.labels.ready}\` again to resume where it left off. If it cannot be repaired, move it elsewhere to start as new (approved answers are not carried over).`),
      ].join("\n"),
    });
  }

  /**
   * 起動時に state を読めなかった run を止める。
   * 完了済みの issue に通知したり、再起動のたびに同じコメントを付けたりしないよう、処理中のラベルが付いた open の issue に限る。
   */
  private async stopUnreadableRuns(): Promise<void> {
    const L = this.cfg.labels;
    for (const [runId, error] of [...this.unreadableRuns]) {
      try {
        const issue = await this.d.tracker.getIssue(issueIdFrom(runId)!);
        this.unreadableRuns.delete(runId);
        if (issue.state !== "open" || !(issue.labels.includes(L.running) || issue.labels.includes(L.blocked))) continue;
        await this.stopUnreadable(issue, runId, error);
      } catch (e) {
        this.log("error", "failed to check issue of unreadable state; will try again", { runId, error: (e as Error).message });
      }
    }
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
