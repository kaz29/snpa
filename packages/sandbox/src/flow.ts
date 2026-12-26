import type { Blocker, Phase, RunRequest, Status } from "@agent-sandbox/common";

/** フローの正常な終わり方。失敗は RunFailure を投げる。 */
export type Outcome = { state: "succeeded" } | { state: "blocked"; blockers: Blocker[] } | { state: "loop_exceeded" };

/** 原因と再試行可否が分かっている失敗。それ以外の例外は、再試行可の INTERNAL_ERROR として扱う。 */
export class RunFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
  }
}

export interface FlowContext {
  req: RunRequest;
  /** SIGTERM などで中断される。コンテナの停止はこれを見て行い、終わってから戻る（例外でもよい） */
  signal: AbortSignal;
  /** status.json の項目を更新する */
  update(patch: Partial<Pick<Status, "loop" | "headSha" | "pushedSha" | "pr" | "lastReview" | "artifacts">>): void;
  /** events.jsonl に追記する。run と phase の開始・終了、blocked、error は実行の枠が書く */
  emit(event: { type: "tests_ran" | "review_result" | "spec_commit" | "pushed" | "pr_created" | "log" } & Record<string, unknown>): void;
  /** フェーズを実行し、開始・終了のイベントと status.phase を書く */
  phase<T>(phase: Phase, body: () => Promise<T>): Promise<T>;
}

export type Flow = (ctx: FlowContext) => Promise<Outcome>;

/** フェーズの実装（#14〜#18）ができるまでの仮のフロー。成功と誤解されないよう、再試行しない失敗で終える。 */
export const unimplementedFlow: Flow = async () => {
  throw new RunFailure("NOT_IMPLEMENTED", "開発フローは未実装です（docs/cli-spec.md）", false);
};
