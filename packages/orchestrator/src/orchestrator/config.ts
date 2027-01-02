import { resolve } from "node:path";
import { RunRequest, t } from "@snpa/common";
import { z } from "zod";
import { printable } from "../default-config.js";

/** RunRequest にそのまま渡す項目は、契約の定義で検証する。ずれると、設定は通るのに run の起動がすべて失敗する */
const request = RunRequest.shape;
const github = request.github.unwrap().shape;

/** proposer.timeoutMs の既定値 */
export const PROPOSER_TIMEOUT_MS = 5 * 60_000;

/** 廃止した項目。黙って捨てると気づけないので、書き換え方を示してエラーにする。書ける項目の一覧には出さない */
const removed = (error: string) => z.undefined({ error }).optional();

/** 知らない項目を誤りにする object。書き間違いを黙って捨てると、既定値のまま動いてしまう。section は直下なら "" */
function known<T extends z.ZodRawShape>(section: string, shape: T) {
  const prefix = section && `${section}.`;
  const names = Object.entries(shape)
    .filter(([, type]) => !(type instanceof z.ZodOptional && type.unwrap() instanceof z.ZodUndefined))
    .map(([name]) => name)
    .join(t("、", ", "));
  return z.strictObject(shape, {
    error: (issue) =>
      issue.code === "unrecognized_keys"
        ? t(`知らない項目です: ${issue.keys.map((key) => printable(`${prefix}${key}`)).join("、")}。${section || "直下"}に書けるのは、${names} です`, `Unknown keys: ${issue.keys.map((key) => printable(`${prefix}${key}`)).join(", ")}. The keys allowed ${section ? `in ${section}` : "at the top level"} are ${names}`)
        : undefined,
  });
}

export const Labels = known("labels", {
  ready: z.string().default("ai:ready"), // 人が付ける: 着手してよい
  running: z.string().default("ai:running"),
  blocked: z.string().default("ai:blocked"), // ブロッカーへの回答待ち
  review: z.string().default("ai:review"), // PR完了・人のレビュー待ち
  loopExceeded: z.string().default("ai:loop-exceeded"), // 人判断待ち
  failed: z.string().default("ai:failed"),
  needsHuman: z.string().default("ai:needs-human"), // 自動処理の対象外
});
export type Labels = z.infer<typeof Labels>;

const moved = (key: string) =>
  removed(t(`sandbox.${key} は廃止しました。sandbox.cli に CLI の起動コマンドだけを書いてください（例: "cli": ["snpa"]）。run や clean の引数は自動で付きます`, `sandbox.${key} has been removed. Write only the command that starts the CLI in sandbox.cli (for example: "cli": ["snpa"]). The arguments such as run and clean are added automatically`));

/** 認証情報の入った環境変数の名前。値を誤って書くことがあるので、エラーの文に書かれた文字列を出さない */
const envNameError = t("環境変数の名前（大文字、数字、_。先頭は数字以外）を書いてください。トークンなどの値は書きません", "Write the name of an environment variable (uppercase letters, digits and _; it must not start with a digit). Do not write values such as tokens");
const envName = z.string({ error: envNameError }).regex(/^[A-Z_][A-Z0-9_]*$/, { error: envNameError });

/** 知らない項目も誤りにする。zod の既定の文は項目名を出すので、差し替える（値をキーに書いた場合に備える） */
const Auth = z
  .strictObject(
    { githubTokenEnv: envName.optional(), claudeOauthTokenEnv: envName.optional(), anthropicApiKeyEnv: envName.optional() },
    { error: t("auth に書けるのは、githubTokenEnv、claudeOauthTokenEnv、anthropicApiKeyEnv だけです", "Only githubTokenEnv, claudeOauthTokenEnv and anthropicApiKeyEnv can be written in auth") },
  )
  .refine((a) => a.claudeOauthTokenEnv === undefined || a.anthropicApiKeyEnv === undefined, {
    error: t("claudeOauthTokenEnv と anthropicApiKeyEnv は、どちらか 1 つだけ書いてください", "Write only one of claudeOauthTokenEnv and anthropicApiKeyEnv"),
  });

export const Config = known("", {
  repo: known("repo", {
    owner: github.owner,
    name: github.repo,
    /** clone 元（URL またはローカルパス） */
    cloneUrl: z.string(),
    /** 作業ブランチの起点。request.json の git.baseBranch にも渡す */
    baseBranch: z.string().min(1).default("main"),
    apiBase: github.apiBase,
  }),
  /** 相対パスは起動した場所から見る。sandbox は別の場所で動くので、絶対パスに直して渡す */
  runsRoot: z.string().min(1).transform((p) => resolve(p)),
  /** issue が閉じてから、runs/<runId>/ を消すまでの日数。null なら消さない */
  runsRetentionDays: z.number().positive().nullable().default(14),
  sandbox: known("sandbox", {
    /** sandbox CLI の起動コマンド。`snpa start` なら省略でき、先頭の "snpa" は動いている snpa 自身になる（start.ts）。引数（run や clean）はオーケストレーターが足す */
    cli: z.array(z.string().min(1), { error: t("sandbox CLI の起動コマンドを、配列で書いてください（`snpa start` で起動するなら省略できます）", "Write the command that starts the sandbox CLI as an array (it can be omitted when starting with `snpa start`)") }).min(1),
    command: moved("command"),
    cleanCommand: moved("cleanCommand"),
    /** 片付けの対象（閉じた issue の run）を調べる間隔 */
    cleanIntervalMs: z.number().int().positive().default(10 * 60_000),
    stallTimeoutMs: z.number().int().positive().default(5 * 60_000),
    killGraceMs: z.number().int().positive().default(10_000),
    monitorIntervalMs: z.number().int().positive().default(1_000),
  }),
  /** ブロッカー解消案を作る AI。stdin に JSON、stdout に JSON 配列。 */
  proposer: known("proposer", { command: z.array(z.string()).min(1), timeoutMs: z.number().int().default(PROPOSER_TIMEOUT_MS) }).optional(),
  /** 出来事に応じてホストで呼ぶコマンド（hooks.ts）。review は、run が完了して ai:review を付けた後 */
  hooks: known("hooks", {
    review: known("hooks.review", {
      command: z.array(z.string().min(1)).min(1),
      timeoutMs: z.number().int().positive().default(60_000),
    }).optional(),
  }).optional(),
  /** このプロジェクトだけで使う認証情報（auth.ts）。書かなければ、起動した環境の共通の値を使う */
  auth: Auth.optional(),
  labels: Labels.prefault({}),
  concurrency: z.number().int().min(1).default(3),
  pollIntervalMs: z.number().int().positive().default(30_000),
  defaultStack: request.stack.optional(),
  maxLoops: request.maxLoops.default(5),
  maxRetries: z.number().int().min(0).default(2),
  retryBackoffMs: z.number().int().min(0).default(60_000),
  maxProposalRounds: z.number().int().min(1).default(3),
  /** 廃止。承認者を制限しているつもりのまま動かさないよう、直し方を示す */
  approvers: removed(
    t("approvers は廃止しました。回答は runs/<runId>/replies/ のファイルで受け取るため、承認できる人は runs/ への書き込み権限で制限してください。設定から approvers を削除すると起動できます", "approvers has been removed. Replies are received as files in runs/<runId>/replies/, so restrict who can approve with write permission to runs/. Delete approvers from the config to start"),
  ),
  git: known("git", {
    userName: z.string().default("agent-orchestrator"),
    userEmail: z.string().default("agent-orchestrator@localhost"),
  }).prefault({}),
});
export type Config = z.infer<typeof Config>;
