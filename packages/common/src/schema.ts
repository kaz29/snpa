import { z } from "zod";

/**
 * 契約バージョン。破壊的変更時に上げる。ただし phase、state、kind などの値を足すときは上げず、読む側を先に公開する
 * （上げると、今ある停止や回答も読めなくなる。docs/contract.md）。
 */
export const SCHEMA_VERSION = 1 as const;

/* ------------------------------------------------------------------ */
/* 共通                                                                */
/* ------------------------------------------------------------------ */

export const Phase = z.enum([
  "spec_analysis", // 仕様分析
  "test_impl", // TDD: テスト実装
  "prod_impl", // プロダクションコード実装
  "review", // レビュー
  "finalize", // PR作成など
]);
export type Phase = z.infer<typeof Phase>;

export const RunState = z.enum([
  "running",
  "succeeded", // PR作成まで完了（人のレビュー待ち）
  "failed", // 失敗（error.retryable で再試行可否を示す）
  "loop_exceeded", // ループ上限超過 → 人判断が必要
  "blocked", // 不明点・ブロッカーで進行不能 → 解消提案→人承認が必要
  "cancelled", // SIGTERM 等で中断
]);
export type RunState = z.infer<typeof RunState>;

/**
 * CLI の終了コード。state と 1:1 で対応させる。
 * 食い違った場合は status.json を正とする（終了コードはプロセス監視用の一次判定）。
 */
export const EXIT_CODES = {
  succeeded: 0,
  failed_retryable: 10,
  loop_exceeded: 20,
  failed_fatal: 30,
  blocked: 40,
  cancelled: 130,
} as const;

export const IsoDateTime = z.string().datetime({ offset: true });
export const RunId = z.string().min(1).regex(/^[A-Za-z0-9._-]+$/, "runId は [A-Za-z0-9._-] のみ");
/** 認証情報を埋め込んだ URL。clone はコンテナから読めるので、clone 元に使えない */
export const CREDENTIAL_URL = /\bhttps?:\/\/[^/\s]*@/i;
const Sha = z.string().regex(/^[0-9a-f]{7,40}$/, "git SHA (7〜40桁の小文字16進)");

/* ------------------------------------------------------------------ */
/* ブロッカー（不明点・依存未解決）                                      */
/* ------------------------------------------------------------------ */

export const Blocker = z.object({
  /** run 内で一意。承認時の対応付けに使う（コメント見出しにも使うため記号制限）。 */
  id: z.string().regex(/^[A-Za-z0-9._-]+$/),
  kind: z.enum(["spec_ambiguity", "missing_dependency", "missing_info", "other"]),
  /** 人に確認したい内容 */
  question: z.string().min(1),
  /** 根拠（指示書の該当箇所、コード位置など） */
  evidence: z.string().default(""),
  /** 未解決のまま進めた場合の影響 */
  impact: z.string().default(""),
  /** AI が置いた仮定の選択肢。確定ではなく提案。 */
  options: z.array(z.object({ label: z.string(), description: z.string() })).default([]),
});
export type Blocker = z.infer<typeof Blocker>;

/** 人が承認した解消内容（resume 時にオーケストレーターが渡す） */
export const Resolution = z.object({
  blockerId: z.string().regex(/^[A-Za-z0-9._-]+$/),
  answer: z.string().min(1),
  approvedBy: z.string().min(1),
  /** 解消内容を反映した仕様コミット（あれば） */
  specCommit: Sha.optional(),
});
export type Resolution = z.infer<typeof Resolution>;

/* ------------------------------------------------------------------ */
/* 入力: オーケストレーター → CLI  (request.json)                      */
/* ------------------------------------------------------------------ */

export const RunRequest = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  runId: RunId,
  /** 同じ runId での再実行時の挙動。resume は status.json / 作業ツリーを引き継ぐ。 */
  mode: z.enum(["new", "resume"]).default("new"),
  issue: z.object({
    /** issue 番号。人が指示書から直接動かすときは無い */
    id: z.string().min(1).optional(),
    title: z.string(),
    url: z.string().url().optional(),
  }),
  /** 指示書のパス（workdir からの相対 or 絶対） */
  specPath: z.string().min(1),
  /** 技術スタック名（例: "php-cakephp", "node-nestjs"）。フロー/イメージの切替キー。 */
  stack: z.string().min(1),
  /** ループ（実装→レビュー）の上限回数 */
  maxLoops: z.number().int().min(1).max(50),
  /**
   * 開始するループ番号。0 は最初から数える（新規・人の仕切り直し）。
   * 1 以上なら、中断したそのループをやり直すところから続ける。CLI は status.loop.current をこの値から始める。
   */
  loopStart: z.number().int().min(0).default(0),
  /** 成果物（status.json / events.jsonl 等）の出力先ディレクトリ */
  outputDir: z.string().min(1),
  /** 作業ディレクトリ（リポジトリのチェックアウト先） */
  workdir: z.string().min(1),
  /**
   * ブランチ設定。作業ブランチはオーケストレーターが issue 検出時に作成し、
   * sandbox はその HEAD から作業してコミットを積む（新規ブランチは切らない）。
   */
  git: z.object({
    baseBranch: z.string().default("main"),
    /** 作業ブランチ名（例: ai/issue-123）。必須。 */
    branch: z.string().min(1),
    /** 作成時点の base の SHA。resume 時のずれ検知に使う。 */
    baseSha: Sha,
    /** Draft PR を使うか（最終PRは常にこのブランチから） */
    draftPr: z.boolean().default(true),
  }),
  /** PR を作るリポジトリ。無ければ CLI は始める前に止める。トークンは環境変数 GITHUB_TOKEN で渡す */
  github: z
    .object({
      owner: z.string().min(1),
      repo: z.string().min(1),
      apiBase: z.string().url().default("https://api.github.com"),
    })
    .optional(),
  /** mode=resume 時: 承認済みブロッカー解消の内容 */
  resolutions: z.array(Resolution).default([]),
  /** 人が再開時に付けた進め方の指示。仕様の変更はここではなく仕様ドキュメントに書く。 */
  instructions: z.string().min(1).optional(),
}).refine((r) => r.loopStart <= r.maxLoops, { path: ["loopStart"], message: "loopStart は maxLoops 以下" });
export type RunRequest = z.infer<typeof RunRequest>;

/* ------------------------------------------------------------------ */
/* 出力1: 現在状態  (status.json — 原子的に上書き)                      */
/* ------------------------------------------------------------------ */

/** コミットする内容に、ホストの認証情報（registries と composerAuth）があったときの error.code。この失敗では、オーケストレーターも push しない */
export const TOKEN_IN_COMMIT = "TOKEN_IN_COMMIT";

export const RunError = z.object({
  code: z.string(), // 例: "SANDBOX_START_FAILED", "TEST_RUNNER_CRASH"
  message: z.string(),
  retryable: z.boolean(),
});

export const Status = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  runId: RunId,
  state: RunState,
  phase: Phase.nullable(),
  loop: z.object({
    current: z.number().int().min(0),
    max: z.number().int().min(1),
  }),
  /** 作業ブランチと現在の HEAD（push 済みとは限らない。pushedSha で区別） */
  branch: z.string().min(1),
  headSha: Sha.nullable(),
  pushedSha: Sha.nullable(),
  pr: z
    .object({
      url: z.string().url(),
      number: z.number().int().positive(),
    })
    .nullable(),
  /** state=blocked のとき、人の確認が必要な項目（それ以外は空） */
  blockers: z.array(Blocker).default([]),
  /** 最後のレビュー結果（loop_exceeded 時に人が見る要約） */
  lastReview: z
    .object({
      verdict: z.enum(["approve", "changes_requested"]),
      openFindings: z.number().int().min(0),
      summary: z.string(),
    })
    .nullable(),
  startedAt: IsoDateTime,
  updatedAt: IsoDateTime,
  finishedAt: IsoDateTime.nullable(),
  /** 生存確認用。running 中は定期更新し、stall 検知に使う。 */
  heartbeatAt: IsoDateTime,
  exitCode: z.number().int().nullable(),
  error: RunError.nullable(),
  /** 成果物の場所（outputDir からの相対パス） */
  artifacts: z.object({
    eventsLog: z.string().default("events.jsonl"),
    reportMd: z.string().optional(),
  }),
});
export type Status = z.infer<typeof Status>;

/* ------------------------------------------------------------------ */
/* 出力2: イベントログ  (events.jsonl — 追記のみ、1行1JSON)             */
/* ------------------------------------------------------------------ */

const EventBase = {
  schemaVersion: z.literal(SCHEMA_VERSION),
  runId: RunId,
  /** run 内で単調増加。欠番検知と順序保証に使う。 */
  seq: z.number().int().min(0),
  ts: IsoDateTime,
};

export const RunEvent = z.discriminatedUnion("type", [
  z.object({ ...EventBase, type: z.literal("run_started"), stack: z.string(), maxLoops: z.number().int() }),
  z.object({ ...EventBase, type: z.literal("phase_started"), phase: Phase, loop: z.number().int().min(0) }),
  z.object({
    ...EventBase,
    type: z.literal("phase_finished"),
    phase: Phase,
    loop: z.number().int().min(0),
    ok: z.boolean(),
    durationMs: z.number().int().min(0),
  }),
  z.object({
    ...EventBase,
    type: z.literal("tests_ran"),
    /** 0 は、実装を始める前の確認 */
    loop: z.number().int().min(0),
    /** テストのコマンドが成功したか（終了コードが 0 か） */
    ok: z.boolean(),
    /** 実行したコマンド */
    command: z.string().optional(),
    /** 失敗の理由。コマンドの終了コード。時間切れのときは無い */
    exitCode: z.number().int().optional(),
    /** 失敗の理由。時間内に終わらず打ち切った */
    timedOut: z.boolean().optional(),
    /** 件数。数えられる実装だけが入れる */
    passed: z.number().int().min(0).optional(),
    failed: z.number().int().min(0).optional(),
  }),
  z.object({
    ...EventBase,
    type: z.literal("review_result"),
    loop: z.number().int().min(0),
    verdict: z.enum(["approve", "changes_requested"]),
    openFindings: z.number().int().min(0),
    summary: z.string(),
  }),
  z.object({ ...EventBase, type: z.literal("blocked"), blockerIds: z.array(z.string()).min(1) }),
  /** 仕様ドキュメント修正のコミット（実装コミットとは分ける） */
  z.object({
    ...EventBase,
    type: z.literal("spec_commit"),
    sha: Sha,
    files: z.array(z.string()).min(1),
    blockerIds: z.array(z.string()).default([]),
  }),
  z.object({ ...EventBase, type: z.literal("pushed"), branch: z.string(), sha: Sha }),
  z.object({ ...EventBase, type: z.literal("pr_created"), url: z.string().url(), number: z.number().int().positive() }),
  z.object({ ...EventBase, type: z.literal("log"), level: z.enum(["debug", "info", "warn", "error"]), message: z.string() }),
  z.object({ ...EventBase, type: z.literal("error"), error: RunError }),
  z.object({
    ...EventBase,
    type: z.literal("run_finished"),
    state: RunState,
    exitCode: z.number().int(),
  }),
]);
export type RunEvent = z.infer<typeof RunEvent>;

/* ------------------------------------------------------------------ */
/* オーケストレーター側イベント (orchestrator-events.jsonl)             */
/* CLI の events.jsonl とは別ファイル。単一ライター原則のため混ぜない。    */
/* ------------------------------------------------------------------ */

export const OrchestratorEvent = z.discriminatedUnion("type", [
  z.object({ ...EventBase, type: z.literal("branch_created"), branch: z.string(), baseSha: Sha }),
  /* 人とのやり取り（docs/human-loop.md）。stopId / replyId は stops/ / replies/ の連番 */
  z.object({
    ...EventBase,
    type: z.literal("stop_recorded"),
    stopId: z.string(),
    kind: z.enum(["blocked", "loop_exceeded", "failed", "needs_human"]),
  }),
  /** 回答案を作り始めた。expiresAt を過ぎても次の記録が無ければ、作成中に落ちたとみなす */
  z.object({ ...EventBase, type: z.literal("draft_started"), stopId: z.string(), round: z.number().int().min(1), expiresAt: IsoDateTime }),
  /** round は何往復目の回答案か */
  z.object({ ...EventBase, type: z.literal("draft_written"), stopId: z.string(), round: z.number().int().min(1) }),
  z.object({ ...EventBase, type: z.literal("draft_failed"), stopId: z.string(), message: z.string() }),
  z.object({
    ...EventBase,
    type: z.literal("reply_accepted"),
    replyId: z.string(),
    stopId: z.string(),
    action: z.enum(["resume", "abort"]),
    repliedBy: z.string(),
  }),
  z.object({
    ...EventBase,
    type: z.literal("reply_rejected"),
    replyId: z.string(),
    /** 回答から読み取れたとき */
    stopId: z.string().optional(),
    reason: z.string(),
  }),
  z.object({ ...EventBase, type: z.literal("proposal_round_limit"), round: z.number().int().min(1) }),
  z.object({ ...EventBase, type: z.literal("resumed"), fromSha: Sha }),
]);
export type OrchestratorEvent = z.infer<typeof OrchestratorEvent>;

/* ------------------------------------------------------------------ */
/* ヘルパ                                                              */
/* ------------------------------------------------------------------ */

/** 終了コード → 状態の対応（オーケストレーター側の判定に使う） */
export function stateFromExitCode(code: number): RunState {
  switch (code) {
    case EXIT_CODES.succeeded:
      return "succeeded";
    case EXIT_CODES.loop_exceeded:
      return "loop_exceeded";
    case EXIT_CODES.blocked:
      return "blocked";
    case EXIT_CODES.cancelled:
      return "cancelled";
    default:
      return "failed";
  }
}

/**
 * failed のうち再試行してよいか。終了コードが 30 でなく、status.error.retryable が false でなければ可（不明なら可）。
 * failed 以外の状態は常に不可。状態は status.json が最終状態を示していればそれを、無ければ終了コードを見る。
 */
export function isRetryable(code: number, status?: Pick<Status, "state" | "error"> | null): boolean {
  const state = status && status.state !== "running" ? status.state : stateFromExitCode(code);
  if (state !== "failed") return false;
  return code !== EXIT_CODES.failed_fatal && status?.error?.retryable !== false;
}

/** events.jsonl を読み、不正行は例外にせず errors に集める */
export function parseEventsJsonl(text: string): { events: RunEvent[]; errors: { line: number; message: string }[] } {
  const events: RunEvent[] = [];
  const errors: { line: number; message: string }[] = [];
  text.split("\n").forEach((raw, i) => {
    const line = raw.trim();
    if (!line) return;
    try {
      const r = RunEvent.safeParse(JSON.parse(line));
      if (r.success) events.push(r.data);
      else errors.push({ line: i + 1, message: r.error.message });
    } catch (e) {
      errors.push({ line: i + 1, message: (e as Error).message });
    }
  });
  return { events, errors };
}
