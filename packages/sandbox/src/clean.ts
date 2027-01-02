import { CHECK_SNPA_VERSIONS, loadStatus, StatusUnreadableError, t, type Status } from "@snpa/common";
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
    throw new Error(t(
      `${e.message}\n何も消していません。${CHECK_SNPA_VERSIONS}\n片付けるには、run が動いていないことを確かめて ${e.path} を消してから、もう一度 clean してください。`,
      `${e.message}\nNothing was removed. ${CHECK_SNPA_VERSIONS}\nTo clean up, make sure the run is not running, remove ${e.path}, and run clean again.`,
    ));
  }
  if (status && isAlive(status)) {
    throw new RunActiveError(t(`run が実行中のため、消しません: ${status.runId}（強制終了した直後なら、2 分ほど待ってください）`, `Not removing because the run is running: ${status.runId} (if you just killed it, wait about 2 minutes)`));
  }
  const key = runKey(outputDir);
  await removeRunContainers(key);
  // 共通キャッシュには run のラベルが無いので、含まれない
  const volumes = (await dockerOk(t("volume の確認", "Listing volumes"), ["volume", "ls", "-q", "--filter", `label=${RUN_LABEL}=${key}`])).split("\n").filter(Boolean);
  if (volumes.length) await dockerOk(t("volume の削除", "Removing volumes"), ["volume", "rm", ...volumes]);
  return volumes.length;
}
