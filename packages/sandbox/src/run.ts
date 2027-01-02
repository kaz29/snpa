import { execFileSync } from "node:child_process";
import { join } from "node:path";
import {
  EXIT_CODES, JsonlEventWriter, RunEvent, SCHEMA_VERSION, t, writeStatusAtomic,
  type RunRequest, type RunState, type Status,
} from "@snpa/common";
import { RunFailure, type Flow, type FlowContext, type Outcome } from "./flow.js";
import { createRedactor, type Redact } from "./redact.js";

export interface RunOptions {
  flow: Flow;
  /** 中断の合図。省略時は中断しない */
  signal?: AbortSignal;
  heartbeatMs?: number;
  /** 中断後、フローの後始末を待つ時間。オーケストレーターが SIGKILL するまでの猶予（既定 10 秒）より短くする */
  cancelGraceMs?: number;
  redact?: Redact;
  /** 記録したイベントを受け取る。秘密情報は除いてある */
  onEvent?: (event: RunEvent) => void;
}

type Finish =
  | Outcome
  | { state: "cancelled" }
  | { state: "failed"; error: NonNullable<Status["error"]> };

const exitCodeOf = (f: Finish): number =>
  f.state === "failed" ? (f.error.retryable ? EXIT_CODES.failed_retryable : EXIT_CODES.failed_fatal) : EXIT_CODES[f.state];

/** 1 回の run を実行し、status.json と events.jsonl を契約どおりに書いて、終了コードを返す。 */
export async function executeRun(req: RunRequest, opts: RunOptions): Promise<number> {
  const redact = opts.redact ?? createRedactor();
  const signal = opts.signal ?? new AbortController().signal;
  const now = () => new Date().toISOString();
  const events = new JsonlEventWriter({ path: join(req.outputDir, "events.jsonl"), runId: req.runId, schema: RunEvent });
  const emit = (e: { type: string } & Record<string, unknown>) => {
    const event = events.emit(redact(e)) as RunEvent; // schema に RunEvent を渡している
    opts.onEvent?.(event);
  };

  const startedAt = now();
  let finished = false; // 中断で打ち切ったフローが、後から上書きしないようにする
  let status: Status = {
    schemaVersion: SCHEMA_VERSION,
    runId: req.runId,
    state: "running",
    phase: null,
    loop: { current: req.loopStart, max: req.maxLoops },
    branch: req.git.branch,
    headSha: headSha(req.workdir),
    pushedSha: null,
    pr: null,
    blockers: [],
    lastReview: null,
    startedAt,
    updatedAt: startedAt,
    finishedAt: null,
    heartbeatAt: startedAt,
    exitCode: null,
    error: null,
    artifacts: { eventsLog: "events.jsonl" },
  };
  const write = (patch: Partial<Status>) => {
    const t = now();
    status = writeStatusAtomic(req.outputDir, redact({ ...status, updatedAt: t, heartbeatAt: t, ...patch }));
  };

  write({});
  emit({ type: "run_started", stack: req.stack, maxLoops: req.maxLoops });

  const heartbeat = setInterval(() => {
    try {
      write({ updatedAt: status.updatedAt });
    } catch (e) {
      // 一時的な書き込みの失敗で run を落とさない。続けば無応答として検知される
      console.error(redact(t(`heartbeat を書けません: ${(e as Error).message}`, `Cannot write the heartbeat: ${(e as Error).message}`)));
    }
  }, opts.heartbeatMs ?? 30_000);

  const writeLive = (patch: Partial<Status>) => {
    if (!finished) write(patch);
  };
  const emitLive: typeof emit = (e) => {
    if (!finished) emit(e);
  };
  const ctx: FlowContext = {
    req,
    signal,
    update: writeLive,
    emit: emitLive,
    phase: async (phase, body) => {
      signal.throwIfAborted(); // 中断後に次のフェーズを始めない
      const begin = Date.now();
      writeLive({ phase });
      emitLive({ type: "phase_started", phase, loop: status.loop.current });
      const end = (ok: boolean) =>
        emitLive({ type: "phase_finished", phase, loop: status.loop.current, ok, durationMs: Date.now() - begin });
      let result;
      try {
        result = await body();
      } catch (e) {
        end(false);
        throw e;
      }
      end(true);
      return result;
    },
  };

  const result = await settle(async () => {
    checkWorkdir(req);
    signal.throwIfAborted();
    return opts.flow(ctx);
  }, signal, opts.cancelGraceMs ?? 8_000);

  finished = true;
  clearInterval(heartbeat);
  const exitCode = exitCodeOf(result);
  try {
    if (result.state === "blocked") emit({ type: "blocked", blockerIds: result.blockers.map((b) => b.id) });
    if (result.state === "failed") emit({ type: "error", error: result.error });
    emit({ type: "run_finished", state: result.state satisfies RunState, exitCode });
  } catch (e) {
    console.error(redact(t(`イベントを書けません: ${(e as Error).message}`, `Cannot write events: ${(e as Error).message}`))); // 正である status.json は必ず書く
  }
  write({
    state: result.state,
    exitCode,
    finishedAt: now(),
    headSha: headSha(req.workdir) ?? status.headSha,
    blockers: result.state === "blocked" ? result.blockers : [],
    error: result.state === "failed" ? result.error : null,
  });
  return exitCode;
}

/** フローの結果を終わり方に直す。中断されたら、後始末を graceMs まで待って cancelled にする。 */
async function settle(run: () => Promise<Outcome>, signal: AbortSignal, graceMs: number): Promise<Finish> {
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  const giveUp = new Promise<Finish>((resolve) => {
    onAbort = () => {
      timer = setTimeout(() => resolve({ state: "cancelled" }), graceMs);
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  const flow = run().then<Finish, Finish>(
    (o) => (o.state === "blocked" && o.blockers.length === 0 ? failure(new RunFailure("EMPTY_BLOCKERS", t("blocked なのに blockers が空です", "The state is blocked but blockers is empty"), false)) : o),
    failure,
  );
  const result = await Promise.race([flow, giveUp]);
  clearTimeout(timer);
  signal.removeEventListener("abort", onAbort!);
  // 中断で止めたコンテナのエラーなどを、失敗として報告しない
  return signal.aborted ? { state: "cancelled" } : result;
}

function failure(e: unknown): Finish {
  const message = e instanceof Error ? e.message : String(e);
  return {
    state: "failed",
    error: e instanceof RunFailure ? { code: e.code, message, retryable: e.retryable } : { code: "INTERNAL_ERROR", message, retryable: true },
  };
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function headSha(workdir: string): string | null {
  try {
    return git(workdir, "rev-parse", "HEAD");
  } catch {
    return null;
  }
}

/** 違うブランチにコミットを積まないよう、オーケストレーターが用意した状態か確かめる。 */
function checkWorkdir(req: RunRequest): void {
  let branch: string;
  try {
    branch = git(req.workdir, "symbolic-ref", "--short", "HEAD");
  } catch (e) {
    throw new RunFailure("WORKDIR_INVALID", t(`workdir のブランチを確認できません: ${req.workdir}: ${(e as Error).message}`, `Cannot check the branch of workdir: ${req.workdir}: ${(e as Error).message}`), false);
  }
  if (branch !== req.git.branch) {
    throw new RunFailure("BRANCH_MISMATCH", t(`作業ブランチが違います: 期待 ${req.git.branch} / 実際 ${branch}`, `Wrong working branch: expected ${req.git.branch} / actual ${branch}`), false);
  }
}
