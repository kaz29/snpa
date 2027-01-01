/*
 * コマンドを別のプロセスグループで動かし、打ち切るときは、そのコマンドが起動したプロセスごと止める。
 */
import { spawn } from "node:child_process";
import { retrySignaled } from "@snpa/common";

/** 打ち切るとき、コマンドが後始末（作りかけの clone の削除など）をするのを待つ時間。過ぎたら SIGKILL */
export const KILL_GRACE_MS = 2_000;

const killGroup = (pid: number | undefined, signal: NodeJS.Signals) => {
  try {
    if (pid !== undefined) process.kill(-pid, signal);
  } catch {
    // グループのプロセスはすべて終了している
  }
};

/** 動いているグループと、このプロセスが終わるときに送るシグナル。別のグループなので、端末の Ctrl-C は届かない */
const running = new Map<number, NodeJS.Signals>();
const killAll = () => {
  for (const [pid, signal] of running) killGroup(pid, signal);
};
process.on("exit", killAll);
// 端末を閉じたときの SIGHUP では exit が呼ばれないので、止めてから、同じシグナルで終わる。
// 後始末をする処理がほかにあれば（snpa start）、任せる。終わるときに exit で止まる
process.once("SIGHUP", () => {
  if (process.listenerCount("SIGHUP") > 0) return;
  killAll();
  process.kill(process.pid, "SIGHUP");
});

export interface GroupOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** 標準入力に渡す内容。省略すれば、標準入力は無い */
  input?: string;
  timeoutMs: number;
  timeoutError: () => Error;
  /** 標準出力と標準エラーのそれぞれの上限（文字数）。超えたら tooLarge の例外 */
  maxOutput?: number;
  tooLarge?: () => Error;
  /** 中断すると、打ち切る */
  signal?: AbortSignal;
  /** このプロセスが終わるときに、まだ動いていれば送るシグナル */
  exitSignal?: NodeJS.Signals;
  /** 端末のシグナルで落ちたらやり直す。起動し直しても安全なコマンドだけに指定する */
  retrySignaled?: boolean;
}

export interface GroupResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

/** コマンドを動かし、終了コードと出力を返す。起動の失敗と打ち切り（時間切れ、出力が多すぎる、中断）は例外。 */
export function runGroup(command: string, args: string[], o: GroupOptions): Promise<GroupResult> {
  // 打ち切ったものは例外になるので、やり直さない
  return retrySignaled(() => runOnce(command, args, o), (r) => (o.retrySignaled ? r.signal : null));
}

function runOnce(command: string, args: string[], o: GroupOptions): Promise<GroupResult> {
  return new Promise((resolve, reject) => {
    if (o.signal?.aborted) return reject(o.signal.reason);
    const child = spawn(command, args, { cwd: o.cwd, env: o.env, stdio: [o.input === undefined ? "ignore" : "pipe", "pipe", "pipe"], detached: true });
    const { pid } = child;
    if (pid !== undefined) running.set(pid, o.exitSignal ?? "SIGKILL");
    let stdout = "";
    let stderr = "";
    let failure: Error | undefined;
    let exited = false;
    let killTimer: NodeJS.Timeout | undefined;

    const settle = () => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      o.signal?.removeEventListener("abort", onAbort);
      if (pid !== undefined) running.delete(pid);
    };
    // 打ち切ったときは、コマンドの終了だけを待つ。出力のパイプは、止めそこねた孫プロセスが持ち続けることがある
    const fail = () => {
      settle();
      killGroup(pid, "SIGKILL");
      reject(failure);
    };
    const abort = (e: Error) => {
      if (failure) return;
      failure = e;
      // コマンドは終わっていて、残ったプロセスが出力を持ち続けている
      if (exited) return fail();
      killGroup(pid, "SIGTERM");
      killTimer = setTimeout(() => killGroup(pid, "SIGKILL"), KILL_GRACE_MS);
    };
    const timer = setTimeout(() => abort(o.timeoutError()), o.timeoutMs);
    const onAbort = () => abort(o.signal!.reason as Error);
    o.signal?.addEventListener("abort", onAbort, { once: true });

    const collect = (add: (s: string) => number) => (s: string) => {
      if (add(s) > (o.maxOutput ?? Infinity)) abort(o.tooLarge?.() ?? new Error("出力が大きすぎます"));
    };
    child.stdout!.setEncoding("utf8").on("data", collect((s) => (stdout += s).length));
    child.stderr!.setEncoding("utf8").on("data", collect((s) => (stderr += s).length));
    child.on("error", (e) => {
      settle();
      reject(e);
    });
    child.on("exit", () => {
      exited = true;
      if (failure) fail();
    });
    child.on("close", (code, signal) => {
      if (failure) return;
      settle();
      resolve({ code, signal, stdout, stderr });
    });
    child.stdin?.on("error", () => {}); // 入力を読まずに終了した場合。理由は終了コードで報告する
    child.stdin?.end(o.input);
  });
}
