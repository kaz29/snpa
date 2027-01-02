import { t } from "@snpa/common";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { BlockerProposal } from "../orchestrator/ports.js";
import { checkProposals, CliExitError, envWithoutGitHubTokens, inputJson, INSTRUCTIONS, InvalidOutputError, outputJsonSchema, parseJson, runCli, runProposer, VERSION_TIMEOUT_MS } from "./common.js";
import type { ProposeOptions, ProposerInput } from "./common.js";

/** `claude -p --output-format json` の出力のうち、使う項目 */
const ClaudeResult = z.object({
  is_error: z.boolean(),
  subtype: z.string().optional(),
  result: z.string().optional(),
  structured_output: z.unknown().optional(),
});

/** claude が、スキーマに合う出力を作れなかったときの subtype。CLI のエラーだが、出力の不正とみなす */
const SCHEMA_ERROR = "error_max_structured_output_retries";
const SchemaError = z.object({ subtype: z.literal(SCHEMA_ERROR) });

/** サブスクリプションのトークンがあれば API キーを除く（両方あると claude は API キーを使い、従量課金になる。sandbox と揃える）。 */
function childEnv(): NodeJS.ProcessEnv {
  const env = envWithoutGitHubTokens();
  if (env.CLAUDE_CODE_OAUTH_TOKEN) delete env.ANTHROPIC_API_KEY;
  return env;
}

/** `claude -p` をツールなしで呼び、ブロッカーの回答案を作る。認証はホストの claude の設定に従う。 */
async function proposeWithClaude(input: ProposerInput, o: ProposeOptions): Promise<BlockerProposal[]> {
  const args = [
    "-p",
    "--output-format", "json",
    "--json-schema", JSON.stringify(outputJsonSchema(input.blockers)),
    "--system-prompt", INSTRUCTIONS,
    "--tools", "",
    "--safe-mode",
    "--strict-mcp-config",
    "--no-session-persistence",
    ...(o.model ? ["--model", o.model] : []),
  ];
  // オーケストレーターの作業ディレクトリにあるファイルを読ませない
  const cwd = mkdtempSync(join(tmpdir(), "claude-proposer-"));
  try {
    const stdout = await runCli({ name: "claude", bin: o.bin, args, stdin: inputJson(input), cwd, env: childEnv(), timeoutMs: o.timeoutMs });
    return checkProposals(structuredOutput(stdout), input.blockers);
  } catch (e) {
    if (e instanceof CliExitError && isSchemaError(e.stdout)) throw schemaError();
    throw e;
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

const schemaError = () => new InvalidOutputError(t(`claude がスキーマに合う出力を作れませんでした (${SCHEMA_ERROR})`, `claude could not produce output matching the schema (${SCHEMA_ERROR})`));

function isSchemaError(stdout: string): boolean {
  try {
    return SchemaError.safeParse(JSON.parse(stdout)).success;
  } catch {
    return false;
  }
}

function structuredOutput(stdout: string): unknown {
  if (isSchemaError(stdout)) throw schemaError();
  const res = ClaudeResult.safeParse(parseJson("claude", stdout));
  if (!res.success) throw new InvalidOutputError(t(`claude の出力が想定した形式ではありません: ${res.error.message}`, `The output of claude is not in the expected format: ${res.error.message}`));
  if (res.data.is_error) throw new Error(t(`claude がエラーを返しました: ${(res.data.result ?? res.data.subtype ?? "不明").slice(0, 400)}`, `claude returned an error: ${(res.data.result ?? res.data.subtype ?? "unknown").slice(0, 400)}`));
  return res.data.structured_output;
}

const version = (bin: string) =>
  runCli({ name: "claude", bin, args: ["--version"], stdin: "", cwd: tmpdir(), env: childEnv(), timeoutMs: VERSION_TIMEOUT_MS });

/** 引数は common.ts の runProposer。終了コードを返す */
export const claude = (argv: string[]) => runProposer("claude", argv, proposeWithClaude, version);
