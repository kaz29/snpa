import { spawn } from "node:child_process";
import { t } from "@snpa/common";
import { RunFailure } from "./flow.js";
import { createRedactor, fragmentLength } from "./redact.js";

export interface DockerOptions {
  /**
   * 中断されたら docker コマンドを止める。コンテナの中のプロセスは止まらないので、別にコンテナを消すこと。
   * 渡さなければ、端末の Ctrl-C や、端末を閉じたときのシグナルでも止まらない（後始末など、途中で止めると残りが出るもの）
   */
  signal?: AbortSignal;
  /** 標準入力に渡す内容 */
  input?: string;
  /** 出力を 1 行ずつ受け取る。秘密情報は伏せてある */
  onLine?: (line: string) => void;
  /** これを過ぎたら docker コマンドを止め、timedOut で返す。中のプロセスは止まらない */
  timeoutMs?: number;
  /** tail に残す行数 */
  tailLines?: number;
}

export interface DockerResult {
  code: number;
  timedOut: boolean;
  stdout: string;
  /** stdout と stderr の末尾。失敗の説明に使う。stdout と違い、秘密情報は伏せてある */
  tail: string;
}

/** 作業用コンテナから外とホストに届かなくするネットワーク（gateway_mode=isolated）に必要な版 */
export const MIN_DOCKER = 28;
export const isSupportedDocker = (serverVersion: string) => Number.parseInt(serverVersion, 10) >= MIN_DOCKER;

const DEFAULT_TAIL_LINES = 20;
/** これより長い行は途中で切る。改行の無い大量の出力でメモリを使い切らないため */
export const MAX_LINE = 8_192;

/** 端末の Ctrl-C、端末を閉じたとき、停止の依頼で届くシグナル */
const TERMINAL_SIGNALS: readonly (NodeJS.Signals | null)[] = ["SIGHUP", "SIGINT", "SIGTERM"];

/** シグナルが届き続けても、いつかは諦める。端末を閉じたときに続けて落ちる回数より、十分に多くする */
const MAX_ATTEMPTS = 100;

/** docker を実行する。0 以外で終わっても例外にしない。 */
export async function docker(args: string[], opts: DockerOptions = {}): Promise<DockerResult> {
  for (let i = 1; ; i++) {
    const { result, killedBy } = await dockerOnce(args, opts);
    // signal を渡さないものは止めてはいけない。別のグループに分かれる前に届いた端末のシグナルで落ちたら、まだ何もしていないので、やり直す
    if (opts.signal || result.timedOut || i >= MAX_ATTEMPTS || !TERMINAL_SIGNALS.includes(killedBy)) return result;
  }
}

function dockerOnce(args: string[], opts: DockerOptions): Promise<{ result: DockerResult; killedBy: NodeJS.Signals | null }> {
  opts.signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    // 端末のシグナルはグループ全体に届くので、止めてはいけないものは別のグループで動かす
    const child = spawn("docker", args, { stdio: ["pipe", "pipe", "pipe"], signal: opts.signal, detached: !opts.signal });
    let stdout = "";
    let timedOut = false;
    const timer = opts.timeoutMs === undefined ? undefined : setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, opts.timeoutMs);
    const tail: string[] = [];
    const onLine = (line: string) => {
      tail.push(line);
      if (tail.length > (opts.tailLines ?? DEFAULT_TAIL_LINES)) tail.shift();
      opts.onLine?.(line);
    };
    const outs = [child.stdout, child.stderr].map((stream) => {
      const lines = new LineSplitter(onLine);
      stream.setEncoding("utf8");
      stream.on("data", (chunk: string) => {
        // 流す出力（setup など）は溜めない
        if (stream === child.stdout && !opts.onLine) stdout += chunk;
        lines.push(chunk);
      });
      return lines;
    });
    child.stdin.on("error", () => {}); // 読まずに終了した場合。理由は終了コードで分かる
    child.stdin.end(opts.input ?? "");
    child.on("error", (e) => {
      clearTimeout(timer);
      if (opts.signal?.aborted) reject(e);
      else reject(new RunFailure("DOCKER_UNAVAILABLE", t(`docker を起動できません: ${e.message}`, `Cannot start docker: ${e.message}`), true));
    });
    child.on("close", (code, killedBy) => {
      clearTimeout(timer);
      for (const o of outs) o.end();
      resolve({ result: { code: code ?? 1, timedOut, stdout: stdout.trim(), tail: tail.join("\n") }, killedBy });
    });
  });
}

/** 上限を説明に書くときの秒数 */
export const seconds = (ms: number) => String(Math.round(ms / 100) / 10);

/** docker を実行し、失敗したら RunFailure にする。標準出力を返す。 */
export async function dockerOk(what: string, args: string[], opts: DockerOptions = {}): Promise<string> {
  const r = await docker(args, opts);
  if (r.timedOut) throw new RunFailure("DOCKER_FAILED", t(`${what}が ${seconds(opts.timeoutMs!)} 秒以内に終わりませんでした:\n${r.tail}`, `${what} did not finish within ${seconds(opts.timeoutMs!)} seconds:\n${r.tail}`), true);
  if (r.code !== 0) throw new RunFailure("DOCKER_FAILED", t(`${what}に失敗しました（docker の終了コード ${r.code}）:\n${r.tail}`, `${what} failed (docker exit code ${r.code}):\n${r.tail}`), true);
  return r.stdout;
}

/** 出力を行に分け、秘密情報を伏せてから、長い行を切る。先に切ると、切れ目にかかった秘密情報の断片を伏せられない */
export class LineSplitter {
  private rest = "";
  private readonly redact = createRedactor();
  constructor(private readonly onLine: (line: string) => void) {}
  push(chunk: string): void {
    const lines = (this.rest + chunk).split("\n");
    // 溜めすぎたことが emit で分かるよう、上限より 1 文字多く残す
    this.rest = lines.pop()!.slice(0, this.limit() + 1);
    for (const l of lines) this.emit(l.replace(/\r$/, ""));
  }
  end(): void {
    if (this.rest) this.emit(this.rest);
    this.rest = "";
  }
  private limit(): number {
    return MAX_LINE + fragmentLength();
  }
  private emit(line: string): void {
    const limit = this.limit();
    // 途中で切ったときだけ、断片が残りうる末尾を捨てる
    const text = line.length > limit ? this.redact(line.slice(0, limit)).slice(0, -fragmentLength()) : this.redact(line);
    this.onLine(text.slice(0, MAX_LINE));
  }
}
