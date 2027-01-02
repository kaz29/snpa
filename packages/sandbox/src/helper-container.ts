import { spawn } from "node:child_process";
import { t } from "@snpa/common";
import { docker, dockerOk, seconds } from "./docker.js";
import { RunFailure } from "./flow.js";
import { ensureImage } from "./image.js";
import { HELPER_LIMITS, limitArgs } from "./limits.js";

/** 中継と出口を動かすイメージ。スタックのイメージには Node.js があるとは限らず、中身も信用しない。
 * 本物の認証情報を渡すので、同じタグで中身が差し替わっても使わないよう、digest で固定する（すべての CPU の種類で共通の値） */
export const HELPER_IMAGE = "node:22.24.0-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400";
export const HELPER_PORT = 8080;
/**
 * 起動を待つ時間。まれに、ほかのコンテナは普通に動いているのに、1 つだけが何も出力しないまま止まる。
 * 待っても動かないので、早めに見切って 1 回だけ作り直す。2 回目は、遅いだけの場合のために長く待つ
 */
const READY_TIMEOUTS_MS = [15_000, 30_000];

/** 外に出るためのネットワーク。run ごとに作ると、Docker のアドレスの枠（既定で 30 個ほど）を倍の速さで使い切るので、標準のものを共用する */
const EXTERNAL = "bridge";

export interface HelperOptions {
  name: string;
  /** 作業用コンテナがいる、外に出られないネットワーク */
  network: string;
  /** run の片付けで消すためのラベル（docker の引数） */
  labels: string[];
  signal: AbortSignal;
  onLine: (line: string) => void;
  /** 使えるようになった後、止めていないのに終わったときに呼ぶ */
  onDown: (e: RunFailure) => void;
}

interface Helper extends HelperOptions {
  /** 失敗の説明に使う名前 */
  what: string;
  /** 内部のネットワークでの名前 */
  alias: string;
  /** コンテナの中で動かす ES モジュール */
  source: string;
  /** 標準入力の 1 行目に渡す設定。待ち受ける場所（host と port）は足して渡す */
  config: Record<string, unknown>;
  /** テスト用。省略時は READY_TIMEOUTS_MS */
  readyTimeoutsMs?: number[];
}

/** 上限までに準備ができなかった */
class NotReady extends RunFailure {}

/**
 * 作業用コンテナと外の間に立つコンテナを起動し、使えるようになるまで待つ。戻り値を呼ぶと止まる（コンテナは run の片付けで消す）。
 * 設定は標準入力で渡す。引数や環境変数に書くと、ps や docker inspect から見える。
 */
export async function startHelper(opts: Helper): Promise<() => void> {
  const { what, name, signal, onLine, readyTimeoutsMs = READY_TIMEOUTS_MS } = opts;
  await ensureImage(HELPER_IMAGE, { signal, onLine });
  for (const [i, timeoutMs] of readyTimeoutsMs.entries()) {
    try {
      return await startOnce(opts, timeoutMs);
    } catch (e) {
      if (!(e instanceof NotReady) || i === readyTimeoutsMs.length - 1) throw e;
      for (const line of [...e.message.split("\n"), t(`${what}コンテナを作り直します`, `Recreating the ${what} container`)]) onLine(line);
      await dockerOk(t(`${what}コンテナの削除`, `Removing the ${what} container`), ["rm", "-f", name]);
    }
  }
  throw new Error(t("readyTimeoutsMs が空です", "readyTimeoutsMs is empty"));
}

async function startOnce(opts: Helper, timeoutMs: number): Promise<() => void> {
  const { what, name, network, signal, onLine, onDown } = opts;
  signal.throwIfAborted();
  // 途中で docker コマンドだけを止めると、後からコンテナができて残るので、signal は渡さない
  await dockerOk(t(`${what}コンテナの作成`, `Creating the ${what} container`), [
    "create", "-i", "--init", "--name", name, "--network", EXTERNAL, ...opts.labels,
    "--user", "65534:65534", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", ...limitArgs(HELPER_LIMITS),
    "--entrypoint", "node", HELPER_IMAGE, "--input-type=module", "-e", opts.source,
  ]);
  await dockerOk(t(`${what}コンテナのネットワークへの接続`, `Connecting the ${what} container to the network`), ["network", "connect", "--alias", opts.alias, network, name]);
  const child = spawn("docker", ["start", "-ai", name], { stdio: ["pipe", "pipe", "pipe"] });
  let stopped = false;
  const stop = () => {
    stopped = true;
    child.stdin.end();
  };
  child.stdin.on("error", () => {}); // 先に終わった場合。理由は close で分かる
  // 内部のネットワークのアドレスだけで待つ。EXTERNAL には無関係のコンテナもいて、すべてで待つと中継を使われる
  child.stdin.write(`${JSON.stringify({ host: opts.alias, port: HELPER_PORT, lang: t("ja", "en"), ...opts.config })}\n`);

  let output = "";
  await new Promise<void>((resolve, reject) => {
    const message = (why: string) => t(`${what}コンテナを用意できません: ${why}\n${output.slice(-2_000)}`, `Cannot prepare the ${what} container: ${why}\n${output.slice(-2_000)}`).trim();
    const failed = (why: string) => reject(new RunFailure("PROXY_FAILED", message(why), true));
    const timer = setTimeout(async () => {
      const state = await docker(["inspect", "-f", "{{json .State}}", name], { timeoutMs: 5_000 }).then((r) => r.tail, (e: Error) => e.message);
      const why = message(t(`${seconds(timeoutMs)} 秒以内に起動しませんでした`, `it did not start within ${seconds(timeoutMs)} seconds`));
      reject(new NotReady("PROXY_FAILED", t(`${why}\nコンテナの状態: ${state}`, `${why}\nContainer state: ${state}`), true));
      signal.removeEventListener("abort", onAbort);
    }, timeoutMs);
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    let ready = false;
    let last = "";
    const receive = (chunk: string) => {
      if (ready) {
        last = (last + chunk).slice(-2_000);
        return chunk.split("\n").filter(Boolean).forEach(onLine);
      }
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
    child.on("close", (code) => {
      settled();
      if (!ready) failed(t(`終了コード ${code}`, `exit code ${code}`));
      else if (!stopped) onDown(new RunFailure("PROXY_FAILED", t(`${what}コンテナが、実行中に止まりました（終了コード ${code}）\n${last}`, `The ${what} container stopped while running (exit code ${code})\n${last}`).trim(), true));
    });
  }).catch((e) => {
    stop();
    throw e;
  });
  return stop;
}
