import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { Blocker, Resolution, Status } from "../schema.js";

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
  retryAt: z.string().optional(),
  proposalCommentId: z.string().optional(),
  blockers: z.array(Blocker).default([]),
  /** 承認済みの解消内容。再開のたびに sandbox へ渡す。 */
  resolutions: z.array(Resolution).default([]),
});
export type RunStateFile = z.infer<typeof RunStateFile>;

export const runDir = (runsRoot: string, runId: string) => join(runsRoot, runId);
export const workDir = (runsRoot: string, runId: string) => join(runDir(runsRoot, runId), "work");
export const outDir = (runsRoot: string, runId: string) => join(runDir(runsRoot, runId), "out");

export function loadState(runsRoot: string, runId: string): RunStateFile | null {
  const p = join(runDir(runsRoot, runId), "state.json");
  if (!existsSync(p)) return null;
  const r = RunStateFile.safeParse(JSON.parse(readFileSync(p, "utf8")));
  return r.success ? r.data : null;
}

/** 原子的に保存（tmp に書いて rename） */
export function saveState(runsRoot: string, state: RunStateFile): void {
  const dir = runDir(runsRoot, state.runId);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, "state.json.tmp");
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  renameSync(tmp, join(dir, "state.json"));
}

export function listStates(runsRoot: string): RunStateFile[] {
  if (!existsSync(runsRoot)) return [];
  return readdirSync(runsRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => loadState(runsRoot, d.name))
    .filter((s): s is RunStateFile => s !== null);
}

/** sandbox が書いた status.json を安全に読む。無い・壊れている場合は null。 */
export function readSandboxStatus(outputDir: string): Status | null {
  const p = join(outputDir, "status.json");
  if (!existsSync(p)) return null;
  try {
    const r = Status.safeParse(JSON.parse(readFileSync(p, "utf8")));
    return r.success ? r.data : null;
  } catch {
    return null;
  }
}
