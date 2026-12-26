import { z } from "zod";
import type { AuthEnv } from "./auth.js";
import type { Sandbox } from "./container.js";
import { RunFailure } from "./flow.js";
import { claudeEnv } from "./proxy.js";

/** 実体の絶対パス。PATH で探すと、setup が HOME に置いた偽物が動きうる */
const CLAUDE_BIN = "/usr/local/bin/claude";
/** 毎回、空の設定ディレクトリで動かす。HOME の設定は、setup で動く依存パッケージのスクリプトも書き換えられる */
const LAUNCH = `CLAUDE_CONFIG_DIR=$(mktemp -d) && export CLAUDE_CONFIG_DIR && exec ${CLAUDE_BIN} "$@"`;

/** コードを読むだけの権限。どの項目が何を防ぐかは docs/container.md「Claude の起動」 */
const READ_ONLY_ARGS = [
  "--safe-mode",
  "--setting-sources", "", // safe-mode でも、設定ファイルの env（通信先）と apiKeyHelper（コマンド）は効く
  "--strict-mcp-config",
  "--tools", "Read,Grep,Glob",
  "--permission-mode", "dontAsk", // 作業ディレクトリの外は、確認の代わりに拒否する
  "--disallowedTools", "Read(//proc/**)",
];

export interface ClaudeRequest<T> {
  systemPrompt: string;
  input: string;
  /** 結果の形 */
  output: z.ZodType<T>;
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

/** コンテナ内の Claude に、コードを読んで決まった形の結果を返させる。ファイルの変更やコマンドの実行はできない。 */
export async function askClaude<T>(sandbox: Sandbox, req: ClaudeRequest<T>): Promise<T> {
  const args = [
    "-p",
    "--output-format", "json",
    "--json-schema", JSON.stringify(z.toJSONSchema(req.output, { target: "draft-7" })),
    "--system-prompt", req.systemPrompt,
    "--no-session-persistence",
    ...READ_ONLY_ARGS,
  ];
  const timeout = AbortSignal.timeout(req.timeoutMs);
  let r;
  try {
    r = await sandbox.execFile(["sh", "-c", LAUNCH, "claude", ...args], {
      env: claudeEnv(req.auth),
      input: req.input,
      signal: AbortSignal.any([req.signal, timeout]),
    });
  } catch (e) {
    if (timeout.aborted && !req.signal.aborted) {
      throw new RunFailure("CLAUDE_TIMEOUT", `Claude が ${Math.round(req.timeoutMs / 1000)} 秒以内に終わりませんでした`, true);
    }
    throw e;
  }

  const res = parseResult(r.stdout);
  if (!res) throw new RunFailure("CLAUDE_FAILED", `Claude の出力を読めません（終了コード ${r.code}）:\n${r.tail.slice(-2_000)}`, true);
  req.log(
    `Claude: ${Object.keys(res.modelUsage ?? {}).join(", ") || "モデル不明"}、${res.num_turns ?? "?"} ターン、API 料金換算 $${res.total_cost_usd?.toFixed(4) ?? "?"}`,
  );
  if (res.is_error || r.code !== 0) throw claudeFailure(res, r.code);
  const parsed = req.output.safeParse(res.structured_output);
  if (!parsed.success) throw new RunFailure("CLAUDE_OUTPUT_INVALID", `Claude の結果の形が不正です:\n${z.prettifyError(parsed.error)}`, true);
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
  const detail = (res.result || res.subtype || `終了コード ${code}`).slice(0, 1_000);
  const status = res.api_error_status ?? 0;
  if (res.api_error === "usage_limit_reached") {
    return new RunFailure("CLAUDE_USAGE_LIMIT", `Claude の利用枠を使い切りました。回復してから再開してください: ${detail}`, false);
  }
  if (status === 401 || status === 403) {
    return new RunFailure("CLAUDE_AUTH_FAILED", `Claude の認証に失敗しました。トークンか API キーを確認してください: ${detail}`, false);
  }
  // 残高や上限額の不足、使えないモデルなど。408 と 429 は混雑や時間切れ
  if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
    return new RunFailure("CLAUDE_REQUEST_REJECTED", `Claude の API に拒否されました: ${detail}`, false);
  }
  return new RunFailure("CLAUDE_FAILED", `Claude がエラーで終わりました: ${detail}`, true);
}
