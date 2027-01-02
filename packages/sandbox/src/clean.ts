import { CHECK_SNPA_VERSIONS, loadStatus, StatusUnreadableError, type Status } from "@snpa/common";
import { removeRunContainers, runKey, RUN_LABEL } from "./container.js";
import { dockerOk } from "./docker.js";
import { isAlive } from "./status.js";

/** 実行中の run を消そうとした */
export class RunActiveError extends Error {}

/** run のコンテナと専用 volume を消し、消した volume の数を返す。共通キャッシュとイメージは残す。何も無ければ何もしない。 */
export async function cleanRun(outputDir: string): Promise<number> {
  let status: Status | null;
  try {
    status = loadStatus(outputDir);
  } catch (e) {
    if (!(e instanceof StatusUnreadableError)) throw e;
    // 実行中かどうかを確かめられないので、何も消さない
    throw new Error(`${e.message}\n何も消していません。${CHECK_SNPA_VERSIONS}\n片付けるには、run が動いていないことを確かめて ${e.path} を消してから、もう一度 clean してください。`);
  }
  if (status && isAlive(status)) {
    throw new RunActiveError(`run が実行中のため、消しません: ${status.runId}（強制終了した直後なら、2 分ほど待ってください）`);
  }
  const key = runKey(outputDir);
  await removeRunContainers(key);
  // 共通キャッシュには run のラベルが無いので、含まれない
  const volumes = (await dockerOk("volume の確認", ["volume", "ls", "-q", "--filter", `label=${RUN_LABEL}=${key}`])).split("\n").filter(Boolean);
  if (volumes.length) await dockerOk("volume の削除", ["volume", "rm", ...volumes]);
  return volumes.length;
}
