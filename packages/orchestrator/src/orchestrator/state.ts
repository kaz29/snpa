import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { Blocker, Resolution } from "@agent-sandbox/common";

/** オーケストレーターが run ごとに持つ最小の状態（DBなし。トラッカーのラベルとこのファイルで復旧する）。 */
export const RunStateFile = z.object({
  runId: z.string(),
  issueId: z.string(),
  issueNumber: z.number().int(),
  branch: z.string(),
  baseSha: z.string(),
  specPath: z.string(),
  stack: z.string(),
  status: z.enum(["running", "retry_wait", "awaiting_approval", "done"]),
  round: z.number().int().default(0), // 提案の往復回数
  retries: z.number().int().default(0),
  /** 次の起動で request.loopStart に渡すループ番号。人の仕切り直しで 0 に戻す。 */
  loopStart: z.number().int().min(0).default(0),
  retryAt: z.string().optional(),
  proposalCommentId: z.string().optional(),
  blockers: z.array(Blocker).default([]),
  /** 承認済みの解消内容。再開のたびに sandbox へ渡す。 */
  resolutions: z.array(Resolution).default([]),
  /** needs-human への引き渡しで、まだトラッカーに伝えられていない理由。伝え終わったら消す。 */
  pendingEscalation: z.string().optional(),
});
export type RunStateFile = z.infer<typeof RunStateFile>;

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
  const r = RunStateFile.safeParse(json);
  if (r.success) return r.data;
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
