import { resolve } from "node:path";
import { z } from "zod";

export const Labels = z.object({
  ready: z.string().default("ai:ready"), // 人が付ける: 着手してよい
  running: z.string().default("ai:running"),
  blocked: z.string().default("ai:blocked"), // ブロッカーへの回答待ち
  review: z.string().default("ai:review"), // PR完了・人のレビュー待ち
  loopExceeded: z.string().default("ai:loop-exceeded"), // 人判断待ち
  failed: z.string().default("ai:failed"),
  needsHuman: z.string().default("ai:needs-human"), // 自動処理の対象外
});
export type Labels = z.infer<typeof Labels>;

export const Config = z.object({
  repo: z.object({
    owner: z.string(),
    name: z.string(),
    /** clone 元（URL またはローカルパス） */
    cloneUrl: z.string(),
    /** 作業ブランチの起点。request.json の git.baseBranch にも渡す */
    baseBranch: z.string().min(1).default("main"),
    apiBase: z.string().default("https://api.github.com"),
  }),
  /** 相対パスは起動した場所から見る。sandbox は別の場所で動くので、絶対パスに直して渡す */
  runsRoot: z.string().min(1).transform((p) => resolve(p)),
  sandbox: z.object({
    /** 例: ["asbx","run","--request","{request}"]。{request} は request.json のパスに置換。 */
    command: z
      .array(z.string())
      .min(1)
      // 再起動時に、残っている sandbox をコマンドラインの request.json のパスで見分ける
      .refine((c) => c.slice(1).some((a) => a.includes("{request}")), "引数に {request} が必要です"),
    /** 閉じた issue の run の volume などを消すコマンド。{outputDir} を置換。無ければ消さない。例: ["asbx","clean","--output-dir","{outputDir}"] */
    cleanCommand: z
      .array(z.string())
      .min(1)
      .refine((c) => c.slice(1).some((a) => a.includes("{outputDir}")), "引数に {outputDir} が必要です")
      .optional(),
    /** 片付けの対象（閉じた issue の run）を調べる間隔 */
    cleanIntervalMs: z.number().int().positive().default(10 * 60_000),
    stallTimeoutMs: z.number().int().positive().default(5 * 60_000),
    killGraceMs: z.number().int().positive().default(10_000),
    monitorIntervalMs: z.number().int().positive().default(1_000),
  }),
  /** ブロッカー解消案を作る AI。stdin に JSON、stdout に JSON 配列。 */
  proposer: z.object({ command: z.array(z.string()).min(1), timeoutMs: z.number().int().default(5 * 60_000) }).optional(),
  labels: Labels.prefault({}),
  concurrency: z.number().int().min(1).default(3),
  pollIntervalMs: z.number().int().positive().default(30_000),
  defaultStack: z.string().optional(),
  maxLoops: z.number().int().min(1).default(5),
  maxRetries: z.number().int().min(0).default(2),
  retryBackoffMs: z.number().int().min(0).default(60_000),
  maxProposalRounds: z.number().int().min(1).default(3),
  /** 廃止。未知のキーは黙って捨てられるので、承認者を制限しているつもりのまま動かさないようエラーにする。 */
  approvers: z
    .undefined({
      error:
        "approvers は廃止しました。回答は runs/<runId>/replies/ のファイルで受け取るため、承認できる人は runs/ への書き込み権限で制限してください。設定から approvers を削除すると起動できます",
    })
    .optional(),
  git: z
    .object({
      userName: z.string().default("agent-orchestrator"),
      userEmail: z.string().default("agent-orchestrator@localhost"),
    })
    .prefault({}),
});
export type Config = z.infer<typeof Config>;
