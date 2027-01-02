import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { t, type Status } from "@snpa/common";

/** コンテナから見えない outputDir に置き、AI に書き換えさせない */
const FINDINGS_FILE = "findings.json";
const APPROVAL_FILE = "approved.json";

export const Finding = z.object({
  /** must が 1 件でもあれば、次のループで直す */
  severity: z.enum(["must", "should"]),
  file: z.string(),
  line: z.number().int().min(1).nullable(),
  problem: z.string().min(1),
  suggestion: z.string(),
});
export type Finding = z.infer<typeof Finding>;

/** 最新の指摘。次のループと、再開した run に渡す */
export const Findings = z.object({
  loop: z.number().int(),
  summary: z.string(),
  findings: z.array(Finding),
  /** 先頭の指摘が、レビューではなく CLI が書いた「テストか lint が通らない」の記録か */
  checksFailed: z.boolean().optional(),
});
export type Findings = z.infer<typeof Findings>;

/** 承認された HEAD と、そのレビュー。push や PR の作成に失敗した後、実装をやり直さずに続けるために残す */
export const Approval = z.object({ headSha: z.string(), review: Findings });
export type Approval = z.infer<typeof Approval>;

function save(path: string, value: unknown): void {
  writeFileSync(`${path}.tmp`, JSON.stringify(value, null, 2));
  renameSync(`${path}.tmp`, path);
}

/** 無ければ null。壊れていれば例外 */
function load<T>(path: string, schema: z.ZodType<T>): T | null {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
  return schema.parse(JSON.parse(text));
}

export const saveFindings = (outputDir: string, findings: Findings) => save(join(outputDir, FINDINGS_FILE), findings);
export const loadFindings = (outputDir: string) => load(join(outputDir, FINDINGS_FILE), Findings);
export const clearFindings = (outputDir: string) => rmSync(join(outputDir, FINDINGS_FILE), { force: true });

export const saveApproval = (outputDir: string, approval: Approval) => save(join(outputDir, APPROVAL_FILE), approval);
export const loadApproval = (outputDir: string) => load(join(outputDir, APPROVAL_FILE), Approval);
export const clearApproval = (outputDir: string) => rmSync(join(outputDir, APPROVAL_FILE), { force: true });

/** 判定は CLI が決める（D26）。上限で止まったとき、人は summary を見て判断する。 */
export function toReview(summary: string, findings: Finding[]): NonNullable<Status["lastReview"]> {
  const must = findings.filter((f) => f.severity === "must");
  const list = must.map((f) => `- ${f.file ? `${f.file}${f.line ? `:${f.line}` : ""}: ` : ""}${f.problem}`);
  return {
    verdict: must.length > 0 ? "changes_requested" : "approve",
    openFindings: must.length,
    summary: [summary.trim(), list.length > 0 && t(`必ず直す指摘:\n${list.join("\n")}`, `Must-fix findings:\n${list.join("\n")}`)].filter(Boolean).join("\n\n"),
  };
}
