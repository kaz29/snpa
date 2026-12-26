import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import type { AuthEnv } from "./auth.js";
import { dockerOk } from "./docker.js";
import { RunFailure } from "./flow.js";
import { ensureImage } from "./image.js";

/** 中継を動かすイメージ。スタックのイメージには Node.js があるとは限らず、中身も信用しない */
export const PROXY_IMAGE = "node:22.24.0-alpine";
/** run 専用のネットワークの中での名前 */
const ALIAS = "claude-proxy";
const PORT = 8080;
const READY_TIMEOUT_MS = 30_000;
/** 作業用コンテナに渡す仮の値。中継が本物に差し替える */
export const PLACEHOLDER = "asbx-placeholder";

export const PROXY_SOURCE = readFileSync(new URL("./proxy-server.mjs", import.meta.url), "utf8");

/** 中継の標準入力に渡す設定。本物の認証情報を含む */
export function proxyConfig(auth: AuthEnv, env: NodeJS.ProcessEnv = process.env) {
  const secret = env[auth]!;
  const swap = auth === "CLAUDE_CODE_OAUTH_TOKEN" ? { header: "authorization", value: `Bearer ${secret}` } : { header: "x-api-key", value: secret };
  return { upstream: "https://api.anthropic.com", port: PORT, ...swap };
}

/** 作業用コンテナで Claude を動かすときの環境変数。本物の認証情報は含まない */
export const claudeEnv = (auth: AuthEnv): Record<string, string> => ({
  ANTHROPIC_BASE_URL: `http://${ALIAS}:${PORT}`,
  [auth]: PLACEHOLDER,
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
});

export interface ProxyOptions {
  auth: AuthEnv;
  name: string;
  network: string;
  /** run の片付けで消すためのラベル（docker の引数） */
  labels: string[];
  signal: AbortSignal;
  onLine: (line: string) => void;
}

/**
 * 中継用コンテナを起動し、使えるようになるまで待つ。戻り値を呼ぶと止まる（コンテナは run の片付けで消す）。
 * 本物の認証情報は標準入力で渡す。引数や環境変数に書くと、ps や docker inspect から見える。
 */
export async function startProxy(opts: ProxyOptions): Promise<() => void> {
  const { name, signal, onLine } = opts;
  await ensureImage(PROXY_IMAGE, { signal, onLine });
  signal.throwIfAborted();
  // 途中で docker コマンドだけを止めると、後からコンテナができて残るので、signal は渡さない
  await dockerOk("中継用コンテナの作成", [
    "create", "-i", "--init", "--name", name, "--network", opts.network, "--network-alias", ALIAS, ...opts.labels,
    "--user", "65534:65534", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
    "--entrypoint", "node", PROXY_IMAGE, "--input-type=module", "-e", PROXY_SOURCE,
  ]);
  const child = spawn("docker", ["start", "-ai", name], { stdio: ["pipe", "pipe", "pipe"] });
  const stop = () => void child.stdin.end();
  child.stdin.on("error", () => {}); // 先に終わった場合。理由は close で分かる
  child.stdin.write(`${JSON.stringify(proxyConfig(opts.auth))}\n`);

  let output = "";
  await new Promise<void>((resolve, reject) => {
    const failed = (why: string) => reject(new RunFailure("PROXY_FAILED", `Claude の API への中継を用意できません: ${why}\n${output.slice(-2_000)}`, true));
    const timer = setTimeout(() => failed(`${READY_TIMEOUT_MS / 1000} 秒以内に起動しませんでした`), READY_TIMEOUT_MS);
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    let ready = false;
    const receive = (chunk: string) => {
      if (ready) return onLine(chunk.trimEnd());
      output += chunk;
      if (!/^ready \d+$/m.test(output)) return;
      ready = true;
      settled();
      resolve();
    };
    const settled = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    };
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", receive);
    child.on("error", (e) => (settled(), failed(e.message)));
    child.on("close", (code) => (settled(), failed(`終了コード ${code}`))); // 起動した後なら、何も起きない
  }).catch((e) => {
    stop();
    throw e;
  });
  return stop;
}
