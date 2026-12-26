import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RunRequest } from "@agent-sandbox/common";

export interface RunExit {
  runId: string;
  exitCode: number | null;
  signal: string | null;
  /** 無応答検知で強制終了した */
  stalled: boolean;
  /** オーケストレーター側の都合（shutdown）で止めた */
  cancelledByUs: boolean;
}

export interface RunHandle {
  runId: string;
  done: Promise<RunExit>;
  cancel(): void;
}

export interface SandboxRunner {
  start(req: RunRequest): RunHandle;
}

export interface RunnerOptions {
  command: string[];
  stallTimeoutMs: number;
  killGraceMs: number;
  monitorIntervalMs: number;
}

/** 前回 attempt の status.json を退避する（最終状態やループ回数を今回のものとして誤読しないため）。無ければ何もしない。 */
export function retireStatus(outputDir: string): void {
  const p = join(outputDir, "status.json");
  if (existsSync(p)) renameSync(p, join(outputDir, "status.prev.json"));
}

/** agent.sandbox CLI を子プロセスとして起動する。契約: request.json を渡し、status.json / events.jsonl を読む。 */
export class ProcessRunner implements SandboxRunner {
  constructor(private readonly opts: RunnerOptions) {}

  start(req: RunRequest): RunHandle {
    mkdirSync(req.outputDir, { recursive: true });
    const requestPath = join(req.outputDir, "request.json");
    writeFileSync(requestPath, JSON.stringify(req, null, 2));

    retireStatus(req.outputDir);

    const [cmd, ...rest] = this.opts.command;
    const args = rest.map((a) => a.replaceAll("{request}", requestPath));
    const logFd = openSync(join(req.outputDir, "cli.log"), "a");
    const child = spawn(cmd!, args, {
      cwd: req.workdir,
      stdio: ["ignore", logFd, logFd],
      env: { ...process.env, AGENT_SANDBOX_RUN_ID: req.runId },
    });
    closeSync(logFd);

    const startedAt = Date.now();
    let stalled = false;
    let cancelledByUs = false;
    let killTimer: NodeJS.Timeout | undefined;

    const terminate = () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), this.opts.killGraceMs);
    };

    const lastActivity = (): number => {
      let t = startedAt;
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
      if (!stalled && Date.now() - lastActivity() > this.opts.stallTimeoutMs) {
        stalled = true;
        terminate();
      }
    }, this.opts.monitorIntervalMs);

    const done = new Promise<RunExit>((resolve) => {
      const finish = (exitCode: number | null, signal: string | null) => {
        clearInterval(monitor);
        if (killTimer) clearTimeout(killTimer);
        resolve({ runId: req.runId, exitCode, signal, stalled, cancelledByUs });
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
