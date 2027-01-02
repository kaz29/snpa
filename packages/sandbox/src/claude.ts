import { z } from "zod";
import { t } from "@snpa/common";
import type { AuthEnv } from "./auth.js";
import { SHELL, type Sandbox } from "./container.js";
import { RunFailure } from "./flow.js";
import { claudeEnv } from "./proxy.js";
import { createRedactor } from "./redact.js";

/** 実体の絶対パス。PATH で探すと、setup が HOME に置いた偽物が動きうる */
const CLAUDE_BIN = "/usr/local/bin/claude";
/** 毎回、空の設定ディレクトリで動かす。HOME の設定は、setup で動く依存パッケージのスクリプトも書き換えられる */
const LAUNCH = `CLAUDE_CONFIG_DIR=$(mktemp -d) && export CLAUDE_CONFIG_DIR && exec ${CLAUDE_BIN} "$@"`;

/** どの項目が何を防ぐかは docs/container.md「Claude の起動」 */
const COMMON_ARGS = [
  "--safe-mode",
  "--setting-sources", "", // safe-mode でも、設定ファイルの env（通信先）と apiKeyHelper（コマンド）は効く
  "--strict-mcp-config",
];

const ACCESS = {
  /** コードを読むだけ */
  read: {
    args: [
      "--tools", "Read,Grep,Glob",
      "--permission-mode", "dontAsk", // 作業ディレクトリの外は、確認の代わりに拒否する
      "--disallowedTools", "Read(//proc/**)",
    ],
    env: {},
  },
  /** 編集とコマンドも許す。制限はコンテナに任せる（D25） */
  edit: {
    args: ["--tools", "Read,Grep,Glob,Edit,Write,Bash", "--permission-mode", "bypassPermissions"],
    env: {
      // 既定は 2 分、最大 10 分。長いテストのために延ばす
      BASH_DEFAULT_TIMEOUT_MS: String(10 * 60_000),
      BASH_MAX_TIMEOUT_MS: String(30 * 60_000),
      // 時間切れのコマンドが裏で続くと、終わるたびに Claude が呼び戻され、結果を返した後も終わらない
      CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
    },
  },
} as const;

export interface ClaudeRequest<T> {
  systemPrompt: string;
  input: string;
  /** 結果の形 */
  output: z.ZodType<T>;
  /** read は読むだけ、edit は作業ファイルの編集とコマンドの実行もできる */
  access: keyof typeof ACCESS;
  auth: AuthEnv;
  signal: AbortSignal;
  timeoutMs: number;
  /** 使用量の記録 */
  log: (message: string) => void;
}

/** `claude -p --output-format json` の出力のうち、使う項目 */
const ClaudeResult = z.object({
  is_error: z.boolean(),
  subtype: z.string().optional(),
  result: z.string().optional(),
  structured_output: z.unknown().optional(),
  api_error: z.string().nullish(),
  api_error_status: z.number().nullish(),
  num_turns: z.number().optional(),
  total_cost_usd: z.number().optional(),
  modelUsage: z.record(z.string(), z.unknown()).optional(),
});
type ClaudeResult = z.infer<typeof ClaudeResult>;

/** コンテナ内の Claude に作業させ、決まった形の結果を返させる。 */
export async function askClaude<T>(sandbox: Sandbox, req: ClaudeRequest<T>): Promise<T> {
  const args = [
    "-p",
    "--output-format", "json",
    "--json-schema", JSON.stringify(z.toJSONSchema(req.output, { target: "draft-7" })),
    "--system-prompt", req.systemPrompt,
    "--no-session-persistence",
    ...COMMON_ARGS,
    ...ACCESS[req.access].args,
  ];
  const timeout = AbortSignal.timeout(req.timeoutMs);
  let r;
  try {
    r = await sandbox.execFile([SHELL, "-c", LAUNCH, "claude", ...args], {
      env: { ...claudeEnv(req.auth), ...ACCESS[req.access].env },
      input: req.input,
      signal: AbortSignal.any([req.signal, timeout]),
    });
  } catch (e) {
    if (timeout.aborted && !req.signal.aborted) {
      throw new RunFailure("CLAUDE_TIMEOUT", t(`Claude が ${Math.round(req.timeoutMs / 1000)} 秒以内に終わりませんでした`, `Claude did not finish within ${Math.round(req.timeoutMs / 1000)} seconds`), true);
    }
    throw e;
  }

  const res = parseResult(r.stdout);
  if (!res) throw new RunFailure("CLAUDE_FAILED", t(`Claude の出力を読めません（終了コード ${r.code}）:\n${r.tail.slice(-2_000)}`, `Cannot read the output of Claude (exit code ${r.code}):\n${r.tail.slice(-2_000)}`), true);
  const models = Object.keys(res.modelUsage ?? {}).join(", ") || t("モデル不明", "unknown model");
  const cost = res.total_cost_usd?.toFixed(4) ?? "?";
  req.log(t(`Claude: ${models}、${res.num_turns ?? "?"} ターン、API 料金換算 $${cost}`, `Claude: ${models}, turns: ${res.num_turns ?? "?"}, API price equivalent $${cost}`));
  if (res.is_error || r.code !== 0) throw claudeFailure(res, r.code);
  const parsed = req.output.safeParse(res.structured_output);
  if (!parsed.success) throw new RunFailure("CLAUDE_OUTPUT_INVALID", t(`Claude の結果の形が不正です:\n${z.prettifyError(parsed.error)}`, `The result of Claude has an invalid shape:\n${z.prettifyError(parsed.error)}`), true);
  return parsed.data;
}

function parseResult(stdout: string): ClaudeResult | null {
  try {
    return ClaudeResult.parse(JSON.parse(stdout));
  } catch {
    return null;
  }
}

/** Claude が報告した失敗を、時間をおけば直るものと、人の対応が要るものに分ける。 */
function claudeFailure(res: ClaudeResult, code: number): RunFailure {
  // 切った後だと、切れ目にかかった秘密情報の断片を伏せられない
  const detail = createRedactor()(res.result || res.subtype || t(`終了コード ${code}`, `exit code ${code}`)).slice(0, 1_000);
  const status = res.api_error_status ?? 0;
  if (res.api_error === "usage_limit_reached") {
    return new RunFailure("CLAUDE_USAGE_LIMIT", t(`Claude の利用枠を使い切りました。回復してから再開してください: ${detail}`, `The Claude usage limit is used up. Resume after it recovers: ${detail}`), false);
  }
  if (status === 401 || status === 403) {
    return new RunFailure("CLAUDE_AUTH_FAILED", t(`Claude の認証に失敗しました。トークンか API キーを確認してください: ${detail}`, `Claude authentication failed. Check the token or API key: ${detail}`), false);
  }
  // 残高や上限額の不足、使えないモデルなど。408 と 429 は混雑や時間切れ
  if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
    return new RunFailure("CLAUDE_REQUEST_REJECTED", t(`Claude の API に拒否されました: ${detail}`, `Rejected by the Claude API: ${detail}`), false);
  }
  return new RunFailure("CLAUDE_FAILED", t(`Claude がエラーで終わりました: ${detail}`, `Claude ended with an error: ${detail}`), true);
}
