import { t } from "@snpa/common";
import type { Tracker } from "./ports.js";

/** 完了した後（since より後）に、人が ai:ready を付け直したか。since が無ければ、付いていれば付け直しとみなす */
export async function relabeledSince(tracker: Tracker, ready: string, issueId: string, since: string | undefined): Promise<boolean> {
  if (!(await tracker.getIssue(issueId)).labels.includes(ready)) return false;
  if (since === undefined) return true;
  // 完了のラベルを付けるときに外した ai:ready が、直後の読み取りにはまだ残っていることがあるので、付いた時刻で見分ける
  const at = await tracker.labeledAt(issueId, ready);
  if (!at) throw new Error(t(`${ready} が付いた時刻を取得できません`, `Cannot get the time ${ready} was added`));
  return Date.parse(at) > Date.parse(since);
}
