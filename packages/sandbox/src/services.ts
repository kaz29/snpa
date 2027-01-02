import { setTimeout as sleep } from "node:timers/promises";
import { t } from "@snpa/common";
import { docker, dockerOk } from "./docker.js";
import { RunFailure } from "./flow.js";
import { ensureImage } from "./image.js";
import { limitArgs, maybeMemoryMessage, memoryMessage } from "./limits.js";
import type { Stack } from "./stack.js";

/* テストに必要な DB など（docs/services.md） */

/** 起動してから `ready` が成功するまでの上限 */
const READY_TIMEOUT_MS = 120_000;
const READY_INTERVAL_MS = 300;
/** 公式のイメージは、root で起動してデータの所有者を直し、専用のユーザーに切り替える。それに要る分だけを足す */
const CAPS = ["CHOWN", "SETUID", "SETGID", "DAC_OVERRIDE", "FOWNER"];

type Service = Stack["services"][string];

export interface ServicesOptions {
  services: Stack["services"];
  /** run の識別子 */
  key: string;
  /** 作業用コンテナがいる、外に出られないネットワーク */
  network: string;
  /** run の片付けで消すためのラベル（docker の引数） */
  labels: string[];
  signal: AbortSignal;
  onLine: (line: string) => void;
  log: (message: string) => void;
  /** 省略時は 120 秒 */
  readyTimeoutMs?: number;
}

/** 1 回の run で使うサービス。コンテナは run の片付けで消すので、失敗しても、ここでは消さない。 */
export class Services {
  private readonly entries: [name: string, service: Service][];
  /** 起動した後に、作業用コンテナで何も実行していない */
  private unused = false;

  constructor(private readonly o: ServicesOptions) {
    this.entries = Object.entries(o.services);
  }

  /** 手元に無いイメージを取得する */
  async pull(): Promise<void> {
    for (const image of new Set(this.entries.map(([, s]) => s.image))) await ensureImage(image, this.o);
  }

  /** すべてを同時に起動し、使えるようになるまで待つ */
  async start(): Promise<void> {
    if (this.entries.length === 0) return;
    const { signal, log } = this.o;
    signal.throwIfAborted();
    const names = this.entries.map(([name]) => name).join(t("、", ", "));
    log(t(`サービスを起動します: ${names}`, `Starting services: ${names}`));
    const at = Date.now();
    // 1 つが失敗したら、残りは待たない。後からコンテナができないよう、すべて終わってから投げる
    const others = new AbortController();
    const failures: unknown[] = [];
    await Promise.all(this.entries.map(([name, service]) =>
      this.startOne(name, service, AbortSignal.any([signal, others.signal])).catch((e) => {
        failures.push(e);
        others.abort();
      }),
    ));
    signal.throwIfAborted();
    if (failures.length > 0) throw failures[0];
    this.unused = true;
    const took = ((Date.now() - at) / 1000).toFixed(1);
    log(t(`サービスの準備ができました: ${names}（${took} 秒）`, `Services are ready: ${names} (${took} s)`));
  }

  /** 作業用コンテナで何かを実行する前に呼ぶ。データが変わりうるので、次の reset で作り直す */
  touch(): void {
    this.unused = false;
  }

  /** コンテナごと作り直し、データを空に戻す。起動してから何も実行していなければ、空のままなので省く。 */
  async reset(): Promise<void> {
    if (this.entries.length === 0 || this.unused) return;
    await dockerOk(t("サービスの削除", "Removing services"), ["rm", "-f", "-v", ...this.entries.map(([name]) => this.container(name))], { signal: this.o.signal });
    await this.start();
  }

  /** 落ちたサービスがあれば失敗にする。テストの失敗として扱うと、AI に無関係な修正をさせてしまう。 */
  async assertRunning(): Promise<void> {
    for (const [name] of this.entries) {
      const exit = await this.exitCode(name);
      if (exit !== null) throw await this.failure(name, t(`テストの間に止まりました（終了コード ${exit}）`, `it stopped during the tests (exit code ${exit})`));
    }
  }

  private container(name: string): string {
    return `snpa-svc-${this.o.key}-${name}`;
  }

  private async startOne(name: string, { image, ready, env, limits }: Service, signal: AbortSignal): Promise<void> {
    const { network, labels, readyTimeoutMs = READY_TIMEOUT_MS } = this.o;
    const container = this.container(name);
    // 途中で docker コマンドだけを止めると、後からコンテナができて残るので、signal は渡さない
    await dockerOk(t(`サービス ${name} の起動`, `Starting service ${name}`), [
      "run", "-d", "--name", container, "--network", network, "--network-alias", name, ...labels,
      "--cap-drop", "ALL", ...CAPS.flatMap((c) => ["--cap-add", c]), "--security-opt", "no-new-privileges", ...limitArgs(limits),
      ...Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
      image,
    ]);
    const deadline = Date.now() + readyTimeoutMs;
    let last = "";
    for (;;) {
      const r = await docker(["exec", container, "sh", "-c", ready], { signal, timeoutMs: Math.max(1, deadline - Date.now()) });
      if (r.code === 0 && !r.timedOut) return;
      last = r.tail || last;
      const exit = await this.exitCode(name, signal);
      if (exit !== null) throw await this.failure(name, t(`ready が成功する前に止まりました（終了コード ${exit}）`, `it stopped before ready succeeded (exit code ${exit})`));
      if (Date.now() >= deadline) {
        throw await this.failure(name, t(`${readyTimeoutMs / 1000} 秒以内に使えるようになりませんでした。ready: ${ready}\n${last}`, `it did not become ready within ${readyTimeoutMs / 1000} seconds. ready: ${ready}\n${last}`));
      }
      await sleep(READY_INTERVAL_MS, undefined, { signal });
    }
  }

  /** 止まっていれば終了コード、動いていれば null */
  private async exitCode(name: string, signal = this.o.signal): Promise<string | null> {
    const state = await dockerOk(t(`サービス ${name} の確認`, `Checking service ${name}`), ["inspect", "--format", "{{.State.Running}} {{.State.ExitCode}}", this.container(name)], { signal });
    const [running, code] = state.split(" ");
    return running === "true" ? null : code!;
  }

  private async failure(name: string, why: string): Promise<RunFailure> {
    const logs = await docker(["logs", "--tail", "20", this.container(name)], { signal: this.o.signal });
    const state = await docker(["inspect", "--format", "{{.State.OOMKilled}} {{.State.ExitCode}}", this.container(name)], { signal: this.o.signal });
    const [oom, code] = state.stdout.split(" ");
    // メモリ不足の記録は、終了より後に届くか、届かないことがある
    const message = oom === "true" ? memoryMessage : code === "137" ? maybeMemoryMessage : null;
    if (message) why += `\n${message(t(`サービス ${name} `, `Service ${name}`), this.o.services[name]!.limits, `services.${name}.limits`)}`;
    return new RunFailure("SERVICE_FAILED", t(`サービス ${name}: ${why}\nログの末尾:\n${logs.tail}`, `Service ${name}: ${why}\nEnd of the log:\n${logs.tail}`), true);
  }
}
