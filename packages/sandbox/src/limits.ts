import { t } from "@snpa/common";
import { docker } from "./docker.js";

/* コンテナが使えるメモリとプロセス数の上限（docs/container.md「コンテナの上限」） */

export interface Limits {
  /** docker の書き方（`4g`、`512m`） */
  memory: string;
  /** プロセスとスレッドの合計 */
  pids: number;
}

export const WORK_LIMITS: Limits = { memory: "4g", pids: 2048 };
/** 付随サービスの 1 つごと */
export const SERVICE_LIMITS: Limits = { memory: "2g", pids: 512 };
/** 中継と出口。CLI の決まったプログラムだけが動くので、設定では変えられない */
export const HELPER_LIMITS: Limits = { memory: "256m", pids: 128 };

/** docker の引数。swap を許すと、上限に達しても遅いまま動き続けるので、使わせない */
export const limitArgs = ({ memory, pids }: Limits) => ["--memory", memory, "--memory-swap", memory, "--pids-limit", String(pids)];

/** 上限に達したことの説明。what は「作業用コンテナ」など、key は stack.yaml の項目 */
export const memoryMessage = (what: string, { memory }: Limits, key: string) =>
  t(
    `${what}がメモリの上限（${memory}）に達し、プロセスが止められました（必要なら、stack.yaml の ${key}.memory で上げてください）`,
    `${what} hit the memory limit (${memory}) and a process was killed (if needed, raise it with ${key}.memory in stack.yaml)`,
  );
/** 強制終了（137）されたが、メモリ不足だったとは確かめられないときの説明 */
export const maybeMemoryMessage = (what: string, { memory }: Limits, key: string) =>
  t(
    `${what}は強制終了されました。メモリの上限（${memory}）に達した可能性があります（必要なら、stack.yaml の ${key}.memory で上げてください）`,
    `${what} was killed. It may have hit the memory limit (${memory}) (if needed, raise it with ${key}.memory in stack.yaml)`,
  );
const pidsMessage = (what: string, { pids }: Limits, key: string) =>
  t(
    `${what}がプロセス数の上限（${pids}）に達し、新しいプロセスを作れませんでした（必要なら、stack.yaml の ${key}.pids で上げてください）`,
    `${what} hit the process limit (${pids}) and could not create new processes (if needed, raise it with ${key}.pids in stack.yaml)`,
  );

/** コンテナを起動してから、上限に達した回数 */
export interface LimitHits {
  memory: number;
  pids: number;
}

/** 読めなければ null（cgroup v1 の Docker や、プロセス数を使い切っていて cat を起動できないとき）。説明を足すためだけに使うので、失敗にはしない。 */
export async function readLimitHits(container: string, signal: AbortSignal): Promise<LimitHits | null> {
  // 絶対パスで起動する。名前だけだと、AI が HOME に置いた偽物が動きうる
  const r = await docker(["exec", container, "/bin/cat", "/sys/fs/cgroup/memory.events", "/sys/fs/cgroup/pids.events"], { signal, timeoutMs: 10_000 });
  const memory = /^oom_kill (\d+)$/m.exec(r.stdout);
  const pids = [...r.stdout.matchAll(/^max (\d+)$/gm)].at(-1); // memory.events にも max があるので、後のほうを見る
  return r.code === 0 && memory && pids ? { memory: Number(memory[1]), pids: Number(pids[1]) } : null;
}

/** 今、プロセス数をほぼ使い切っているか。コンテナの外から数えるので、中で何も起動できなくても分かる */
async function pidsExhausted(container: string, { pids }: Limits, signal: AbortSignal): Promise<boolean> {
  const r = await docker(["stats", "--no-stream", "--format", "{{.PIDs}}", container], { signal, timeoutMs: 10_000 });
  return r.code === 0 && Number(r.stdout) >= pids * 0.9; // 失敗したプロセスが終わった分だけ、上限より少し減っている
}

/** before を読んでから今までに上限に達していれば、その説明 */
export async function limitMessages(container: string, before: LimitHits | null, what: string, limits: Limits, key: string, signal: AbortSignal): Promise<string[]> {
  if (!before) return [];
  const after = await readLimitHits(container, signal);
  if (!after) return (await pidsExhausted(container, limits, signal)) ? [pidsMessage(what, limits, key)] : [];
  return [
    ...(after.memory > before.memory ? [memoryMessage(what, limits, key)] : []),
    ...(after.pids > before.pids ? [pidsMessage(what, limits, key)] : []),
  ];
}
