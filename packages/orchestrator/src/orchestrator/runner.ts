import { t } from "@snpa/common";
import { execFileSync, spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RunRequest } from "@snpa/common";
import { runGroup } from "./process-group.js";

export interface RunExit {
  runId: string;
  exitCode: number | null;
  signal: string | null;
  /** 無応答検知で強制終了した */
  stalled: boolean;
  /** オーケストレーター側の都合（shutdown）で止めた */
  cancelledByUs: boolean;
  /** 起動はしたが続けられないので止めた理由。起動の失敗として扱う */
  startError?: Error;
}

export interface RunHandle {
  runId: string;
  done: Promise<RunExit>;
  cancel(): void;
}

export interface SandboxRunner {
  start(req: RunRequest): RunHandle;
  /**
   * 前回のオーケストレーターが強制終了して残った sandbox を止める。まだ動いていれば true（消えるまで繰り返し呼ぶ）。
   * 同じ run かどうかを確かめられなければ例外。
   */
  stopOrphan(outputDir: string): boolean;
  /** 終わった run が残したもの（volume など）を消す。失敗したら例外。 */
  clean(outputDir: string): Promise<void>;
}

/** 片付けのコマンドを待つ上限。tick を止め続けないため */
const CLEAN_TIMEOUT_MS = 60_000;

/** 無応答の確認が予定よりこれ以上遅れたら、そこから数え直す */
const CLOCK_GAP_MS = 30_000;

export interface RunnerOptions {
  /** sandbox CLI の起動コマンド */
  cli: string[];
  /** コミットする人。sandbox にも同じものを渡す */
  git: { userName: string; userEmail: string };
  stallTimeoutMs: number;
  killGraceMs: number;
  monitorIntervalMs: number;
  /** sandbox CLI に渡す環境変数。省略すれば process.env */
  env?: NodeJS.ProcessEnv;
}

/** 前回 attempt の status.json を退避する（最終状態やループ回数を今回のものとして誤読しないため）。無ければ何もしない。 */
export function retireStatus(outputDir: string): void {
  const p = join(outputDir, "status.json");
  if (existsSync(p)) renameSync(p, join(outputDir, "status.prev.json"));
}

const requestPathOf = (outputDir: string) => join(outputDir, "request.json");
const pidPathOf = (outputDir: string) => join(outputDir, "sandbox.pid");

/** 動いているプロセスのコマンドライン。無ければ null */
export function commandLineOf(pid: number): string | null {
  if (existsSync("/proc/self/cmdline")) {
    try {
      return readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ");
    } catch (e) {
      if (["ENOENT", "ESRCH"].includes((e as NodeJS.ErrnoException).code ?? "")) return null;
      throw e;
    }
  }
  try {
    return execFileSync("ps", ["-ww", "-o", "command=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch (e) {
    if ((e as { status?: number | null }).status === 1) return null; // 該当なし
    throw e;
  }
}

/** sandbox CLI を子プロセスとして起動する。契約: request.json を渡し、status.json / events.jsonl を読む。 */
export class ProcessRunner implements SandboxRunner {
  /** 残っていた sandbox に SIGTERM を送った時刻（outputDir ごと） */
  private readonly orphans = new Map<string, number>();

  constructor(private readonly opts: RunnerOptions) {}

  stopOrphan(outputDir: string): boolean {
    const pidPath = pidPathOf(outputDir);
    if (!existsSync(pidPath)) return false;
    const pid = Number(readFileSync(pidPath, "utf8"));
    // PID は使い回されるので、コマンドラインにこの run の request.json があるものだけを止める
    if (!(Number.isInteger(pid) && pid > 1) || !commandLineOf(pid)?.includes(requestPathOf(outputDir))) {
      rmSync(pidPath, { force: true });
      this.orphans.delete(outputDir);
      return false;
    }
    const since = this.orphans.get(outputDir);
    if (since === undefined) this.orphans.set(outputDir, Date.now());
    else if (Date.now() - since < this.opts.killGraceMs) return true;
    try {
      process.kill(pid, since === undefined ? "SIGTERM" : "SIGKILL");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e; // 確認の直後に終わったなら、次の呼び出しで片付く
    }
    return true;
  }

  async clean(outputDir: string): Promise<void> {
    mkdirSync(outputDir, { recursive: true }); // 消されていると、起動できない
    const [cmd, ...rest] = this.opts.cli;
    // start と同じく、リポジトリの中身に左右されない場所で動かす
    const args = [...rest, "clean", "--output-dir", outputDir];
    const { code, signal, stderr } = await runGroup(cmd!, args, {
      cwd: outputDir,
      env: this.opts.env,
      timeoutMs: CLEAN_TIMEOUT_MS,
      timeoutError: () => new Error(t(`clean が ${CLEAN_TIMEOUT_MS / 1000} 秒以内に終わりませんでした`, `clean did not finish within ${CLEAN_TIMEOUT_MS / 1000} seconds`)),
      maxOutput: 1024 * 1024,
    });
    if (code !== 0) throw new Error(t(`Command failed: ${[cmd, ...args].join(" ")}（${signal ?? `終了コード ${code}`}）\n${stderr}`, `Command failed: ${[cmd, ...args].join(" ")} (${signal ?? `exit code ${code}`})\n${stderr}`));
  }

  start(req: RunRequest): RunHandle {
    mkdirSync(req.outputDir, { recursive: true });
    const requestPath = requestPathOf(req.outputDir);
    writeFileSync(requestPath, JSON.stringify(req, null, 2));

    const { cli: [cmd, ...rest], git } = this.opts;
    const logFd = openSync(join(req.outputDir, "cli.log"), "a");
    const child = spawn(cmd!, [...rest, "run", "--request", requestPath], {
      cwd: req.outputDir, // リポジトリの中身に左右されない場所
      stdio: ["ignore", logFd, logFd],
      env: {
        ...(this.opts.env ?? process.env), SNPA_RUN_ID: req.runId,
        GIT_AUTHOR_NAME: git.userName, GIT_AUTHOR_EMAIL: git.userEmail, GIT_COMMITTER_NAME: git.userName, GIT_COMMITTER_EMAIL: git.userEmail,
      },
    });
    closeSync(logFd);
    let startError: Error | undefined;
    try {
      if (child.pid) writeFileSync(pidPathOf(req.outputDir), String(child.pid)); // 強制終了された後の再起動で使う
    } catch (e) {
      startError = new Error(t(`sandbox.pid を書けませんでした。書き込めるようにしてください: ${(e as Error).message}`, `Could not write sandbox.pid. Make it writable: ${(e as Error).message}`));
    }

    const startedAt = Date.now();
    let checkedAt = startedAt;
    /** 時計が飛んだ後は、ここから無応答を数え直す */
    let countFrom = startedAt;
    let stalled = false;
    let cancelledByUs = false;
    let killTimer: NodeJS.Timeout | undefined;

    const terminate = () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), this.opts.killGraceMs);
    };

    const lastActivity = (): number => {
      let t = countFrom;
      for (const f of ["status.json", "events.jsonl"]) {
        try {
          t = Math.max(t, statSync(join(req.outputDir, f)).mtimeMs);
        } catch {
          /* まだ無い */
        }
      }
      return t;
    };

    const monitor = setInterval(() => {
      const now = Date.now();
      // 確認の間が大きく空いたのは、スリープなどでこちらも sandbox も止まっていたためで、無応答とは言えない
      if (now - checkedAt - this.opts.monitorIntervalMs >= CLOCK_GAP_MS) countFrom = now;
      checkedAt = now;
      if (!stalled && now - lastActivity() > this.opts.stallTimeoutMs) {
        stalled = true;
        terminate();
      }
    }, this.opts.monitorIntervalMs);

    // PID を残せない sandbox は、再起動後に見つけられず二重に起動しうるので、続けさせない
    if (startError) terminate();

    const done = new Promise<RunExit>((resolve) => {
      const finish = (exitCode: number | null, signal: string | null) => {
        clearInterval(monitor);
        if (killTimer) clearTimeout(killTimer);
        try {
          rmSync(pidPathOf(req.outputDir), { force: true });
        } catch {
          // 残っても、次の起動の stopOrphan が確かめる。ここで例外を出すと、オーケストレーターごと落ちる
        }
        resolve({ runId: req.runId, exitCode, signal, stalled, cancelledByUs, startError });
      };
      child.on("close", (code, signal) => finish(code, signal));
      child.on("error", () => finish(null, null)); // 起動失敗
    });

    return {
      runId: req.runId,
      done,
      cancel: () => {
        cancelledByUs = true;
        terminate();
      },
    };
  }
}
