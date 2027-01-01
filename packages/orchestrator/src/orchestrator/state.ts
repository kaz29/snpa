import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { IsoDateTime, Resolution, SeqId, StopClosed } from "@snpa/common";
import { Completion } from "./completion.js";

/** state.json の項目。入れ子のオブジェクトも、知らない項目を残すために loose にする */
const Fields = z.object({
  runId: z.string(),
  issueId: z.string(),
  issueNumber: z.number().int(),
  /** 着手したときの issue の題名。後から書き換えられても、起動にはこれを使う。項目の無い以前の版の state では、次の起動で決まる */
  issueTitle: z.string().optional(),
  branch: z.string(),
  baseSha: z.string(),
  specPath: z.string(),
  stack: z.string(),
  /** 指示書としてコミットした issue の本文。付け直しのとき、本文が変わったか、ファイルを人が直したかを見分ける */
  issueSpec: z.string().optional(),
  status: z.enum(["running", "retry_wait", "waiting_human", "done"]),
  round: z.number().int().default(0), // blocked で止まった回数（往復の回数）。maxProposalRounds を超えたら回答案を作らない
  retries: z.number().int().default(0),
  /** 次の起動で request.loopStart に渡すループ番号。人の仕切り直しで 0 に戻す。 */
  loopStart: z.number().int().min(0).default(0),
  retryAt: z.string().optional(),
  /** 最後の停止（stops/<stopId>.json） */
  currentStopId: SeqId.optional(),
  /** 最後に解決した停止。closed.json / receipts/ を書く前に落ちたとき、ここから補う。 */
  lastClosed: z.looseObject({ stopId: SeqId, reason: StopClosed.shape.reason, replyId: SeqId.optional() }).optional(),
  /** issue にまだ反映できていない状態ラベル。label が null なら「すべて外す」。反映できたら消す。 */
  pendingLabel: z.looseObject({ label: z.string().nullable(), since: IsoDateTime }).optional(),
  /** 完了したときの、残っている用事（completion.ts）。用事が無くなれば消す。 */
  completion: Completion.optional(),
  /** 承認済みの解消内容。再開のたびに sandbox へ渡す。 */
  resolutions: z.array(Resolution.loose()).default([]),
  /** 起動した後、まだ片付けていない（sandbox の volume が残っていることがある）。issue が閉じたら片付けて false に戻す。 */
  needsClean: z.boolean().default(false),
  /** 適用した回答の instructions。次の停止・仕切り直し・終了まで、起動のたびに sandbox へ渡す。 */
  instructions: z.string().min(1).optional(),
});

/** オーケストレーターが run ごとに持つ最小の状態（DBなし。トラッカーのラベルとこのファイルで復旧する）。 */
// 知らない項目は、新しい版に戻したときに失わないよう、保存しても残す
export const RunStateFile = Fields.loose();
export type RunStateFile = z.infer<typeof Fields>;

/** 読み込むときの形。以前の版が書いた pendingComment / pendingReady は、読むだけで書かない */
const StoredState = Fields.extend({
  pendingComment: z.string().min(1).optional(),
  pendingReady: z.number().int().optional(),
}).loose();

function fromStored({ pendingComment, pendingReady, ...state }: z.infer<typeof StoredState>): RunStateFile {
  if (!state.completion && (pendingComment !== undefined || pendingReady !== undefined)) {
    // 保存する前に読み直しても同じ記録とみなせるよう、id は固定する
    state.completion = { id: "legacy", ready: pendingReady, comment: pendingComment };
  }
  return state;
}

export const runDir = (runsRoot: string, runId: string) => join(runsRoot, runId);
export const workDir = (runsRoot: string, runId: string) => join(runDir(runsRoot, runId), "work");
export const outDir = (runsRoot: string, runId: string) => join(runDir(runsRoot, runId), "out");

/** state.json はあるが読めない。「state なし」（新規）とは区別し、人に引き渡す。 */
export class StateUnreadableError extends Error {
  constructor(
    readonly path: string,
    readonly reason: string,
    cause: unknown,
  ) {
    super(`${path} を読めません: ${reason}`, { cause });
    this.name = "StateUnreadableError";
  }
}

/** state.json を読む。無ければ null、読めなければ（読み取り失敗・JSON の破損・スキーマ不一致）StateUnreadableError。 */
export function loadState(runsRoot: string, runId: string): RunStateFile | null {
  const p = join(runDir(runsRoot, runId), "state.json");
  let text: string;
  try {
    text = readFileSync(p, "utf8");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    throw new StateUnreadableError(p, `ファイルの読み取りに失敗しました（${code}）`, e);
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (e) {
    throw new StateUnreadableError(p, "JSON として壊れています", e);
  }
  const r = StoredState.safeParse(json);
  if (r.success) return fromStored(r.data);
  const fields = [...new Set(r.error.issues.map((i) => i.path.join(".") || "全体"))].join(", ");
  throw new StateUnreadableError(p, `形式が合いません（${fields}）`, r.error);
}

/** 原子的に保存（tmp に書いて rename） */
export function saveState(runsRoot: string, state: RunStateFile): void {
  const dir = runDir(runsRoot, state.runId);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, "state.json.tmp");
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  renameSync(tmp, join(dir, "state.json"));
}

/** issue-<N> の run ディレクトリの runId を列挙する。runsRoot が無ければ空。 */
export function listRunIds(runsRoot: string): string[] {
  try {
    return readdirSync(runsRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory() && /^issue-\d+$/.test(d.name))
      .map((d) => d.name);
  } catch (e) {
    // 先に有無を確かめても、読むまでの間に消えることがある
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
}

/** 消す途中の run の置き場所。state.json を直下に持たないので、run としては読まれない。 */
const trashDir = (runsRoot: string) => join(runsRoot, ".trash");

/** run のファイルをすべて消す。途中で落ちても半端な run が残らないよう、先に名前を変えて runs/ から外す。 */
export async function removeRun(runsRoot: string, runId: string): Promise<void> {
  mkdirSync(trashDir(runsRoot), { recursive: true });
  renameSync(runDir(runsRoot, runId), join(trashDir(runsRoot), `${runId}-${Date.now()}`));
  await emptyTrash(runsRoot);
}

/** 前回消し切れなかったものを消す。無ければ何もしない。 */
export async function emptyTrash(runsRoot: string): Promise<void> {
  await rm(trashDir(runsRoot), { recursive: true, force: true, maxRetries: 3 });
}

/** コメントで承認していた版の state.json が、処理の途中で残っている。 */
export class LegacyStateError extends Error {
  constructor(readonly runs: { runId: string; reason: string }[]) {
    super(
      [
        "以前の版（issue コメントと ai:approved による承認）で処理中だった run が残っているため、起動できません。",
        ...runs.map((r) => `- ${r.runId}: ${r.reason}`),
        "以前の版で片付けてから起動してください（docs/human-loop.md「移行」）。",
      ].join("\n"),
    );
    this.name = "LegacyStateError";
  }
}

/** 旧 state が 1 つでも残っていれば、対象をすべて示して LegacyStateError。JSON として読めないものは壊れた state として別に扱う。 */
export function assertNoLegacyStates(runsRoot: string): void {
  if (!existsSync(runsRoot)) return;
  const runs: { runId: string; reason: string }[] = [];
  for (const d of readdirSync(runsRoot, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    let s: { status?: unknown; pendingEscalation?: unknown } | null;
    try {
      s = JSON.parse(readFileSync(join(runDir(runsRoot, d.name), "state.json"), "utf8"));
    } catch {
      continue;
    }
    const reasons = [
      s?.status === "awaiting_approval" ? "承認待ち（awaiting_approval）" : "",
      s?.pendingEscalation !== undefined ? "issue に伝えられていない停止（pendingEscalation）" : "",
    ].filter(Boolean);
    if (reasons.length) runs.push({ runId: d.name, reason: reasons.join("、") });
  }
  if (runs.length) throw new LegacyStateError(runs);
}

/** 全 run の state を読む。読めないものは broken に分け、他の run の読み取りを止めない。 */
export function listStates(runsRoot: string): { states: RunStateFile[]; broken: { runId: string; error: StateUnreadableError }[] } {
  const states: RunStateFile[] = [];
  const broken: { runId: string; error: StateUnreadableError }[] = [];
  if (!existsSync(runsRoot)) return { states, broken };
  for (const d of readdirSync(runsRoot, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    try {
      const s = loadState(runsRoot, d.name);
      if (s) states.push(s);
    } catch (e) {
      if (!(e instanceof StateUnreadableError)) throw e;
      broken.push({ runId: d.name, error: e });
    }
  }
  return { states, broken };
}
