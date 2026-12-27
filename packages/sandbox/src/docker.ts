import { spawn } from "node:child_process";
import { RunFailure } from "./flow.js";

export interface DockerOptions {
  /** 中断されたら docker コマンドを止める。コンテナの中のプロセスは止まらないので、別にコンテナを消すこと */
  signal?: AbortSignal;
  /** 標準入力に渡す内容 */
  input?: string;
  /** 出力を 1 行ずつ受け取る */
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
  /** stdout と stderr の末尾。失敗の説明に使う */
  tail: string;
}

/** 作業用コンテナから外とホストに届かなくするネットワーク（gateway_mode=isolated）に必要な版 */
export const MIN_DOCKER = 28;
export const isSupportedDocker = (serverVersion: string) => Number.parseInt(serverVersion, 10) >= MIN_DOCKER;

const DEFAULT_TAIL_LINES = 20;
/** これより長い行は途中で切る。改行の無い大量の出力でメモリを使い切らないため */
const MAX_LINE = 8_192;

/** docker を実行する。0 以外で終わっても例外にしない。 */
export function docker(args: string[], opts: DockerOptions = {}): Promise<DockerResult> {
  opts.signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn("docker", args, { stdio: ["pipe", "pipe", "pipe"], signal: opts.signal });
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
      else reject(new RunFailure("DOCKER_UNAVAILABLE", `docker を起動できません: ${e.message}`, true));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      for (const o of outs) o.end();
      resolve({ code: code ?? 1, timedOut, stdout: stdout.trim(), tail: tail.join("\n") });
    });
  });
}

/** 上限を説明に書くときの秒数 */
export const seconds = (ms: number) => String(Math.round(ms / 100) / 10);

/** docker を実行し、失敗したら RunFailure にする。標準出力を返す。 */
export async function dockerOk(what: string, args: string[], opts: DockerOptions = {}): Promise<string> {
  const r = await docker(args, opts);
  if (r.timedOut) throw new RunFailure("DOCKER_FAILED", `${what}が ${seconds(opts.timeoutMs!)} 秒以内に終わりませんでした:\n${r.tail}`, true);
  if (r.code !== 0) throw new RunFailure("DOCKER_FAILED", `${what}に失敗しました（docker の終了コード ${r.code}）:\n${r.tail}`, true);
  return r.stdout;
}

class LineSplitter {
  private rest = "";
  constructor(private readonly onLine: (line: string) => void) {}
  push(chunk: string): void {
    const lines = (this.rest + chunk).split("\n");
    this.rest = lines.pop()!.slice(0, MAX_LINE);
    for (const l of lines) this.onLine(l.slice(0, MAX_LINE).replace(/\r$/, ""));
  }
  end(): void {
    if (this.rest) this.onLine(this.rest);
    this.rest = "";
  }
}
