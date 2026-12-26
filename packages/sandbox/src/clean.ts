import { readStatus } from "@agent-sandbox/common";
import { removeRunContainers, runKey, RUN_LABEL } from "./container.js";
import { dockerOk } from "./docker.js";

/** heartbeat（約 30 秒ごと）がこれより新しければ、実行中とみなす */
const ALIVE_MS = 2 * 60_000;

/** 実行中の run を消そうとした */
export class RunActiveError extends Error {}

/** run のコンテナと専用 volume を消し、消した volume の数を返す。共通キャッシュとイメージは残す。何も無ければ何もしない。 */
export async function cleanRun(outputDir: string): Promise<number> {
  const status = readStatus(outputDir);
  if (status?.state === "running" && Date.now() - Date.parse(status.heartbeatAt) < ALIVE_MS) {
    throw new RunActiveError(`run が実行中のため、消しません: ${status.runId}（強制終了した直後なら、2 分ほど待ってください）`);
  }
  const key = runKey(outputDir);
  await removeRunContainers(key);
  // 共通キャッシュには run のラベルが無いので、含まれない
  const volumes = (await dockerOk("volume の確認", ["volume", "ls", "-q", "--filter", `label=${RUN_LABEL}=${key}`])).split("\n").filter(Boolean);
  if (volumes.length) await dockerOk("volume の削除", ["volume", "rm", ...volumes]);
  return volumes.length;
}
