import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { BlockerProposal } from "../orchestrator/ports.js";
import { checkProposals, envWithoutGitHubTokens, inputJson, INSTRUCTIONS, parseJson, ProposerOutput, runCli, runProposer, VERSION_TIMEOUT_MS } from "./common.js";
import type { ProposeOptions, ProposerInput } from "./common.js";

/** `claude -p --output-format json` の出力のうち、使う項目 */
const ClaudeResult = z.object({
  is_error: z.boolean(),
  subtype: z.string().optional(),
  result: z.string().optional(),
  structured_output: z.unknown().optional(),
});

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
    "--json-schema", JSON.stringify(z.toJSONSchema(ProposerOutput, { target: "draft-7" })),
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
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

function structuredOutput(stdout: string): unknown {
  const res = ClaudeResult.safeParse(parseJson("claude", stdout));
  if (!res.success) throw new Error(`claude の出力が想定した形式ではありません: ${res.error.message}`);
  if (res.data.is_error) throw new Error(`claude がエラーを返しました: ${(res.data.result ?? res.data.subtype ?? "不明").slice(0, 400)}`);
  return res.data.structured_output;
}

const version = (bin: string) =>
  runCli({ name: "claude", bin, args: ["--version"], stdin: "", cwd: tmpdir(), env: childEnv(), timeoutMs: VERSION_TIMEOUT_MS });

/** 引数は common.ts の runProposer。終了コードを返す */
export const claude = (argv: string[]) => runProposer("claude", argv, proposeWithClaude, version);
