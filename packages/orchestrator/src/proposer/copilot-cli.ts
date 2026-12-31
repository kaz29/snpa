import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BlockerProposal } from "../orchestrator/ports.js";
import { checkProposals, duplicateProposalKey, envWithoutGitHubTokens, idOfKey, inputJson, INSTRUCTIONS, InvalidOutputError, parseJson, runCli, runProposer, VERSION_TIMEOUT_MS } from "./common.js";
import type { ProposeOptions, ProposerInput } from "./common.js";

/** Copilot CLI には出力の JSON Schema を指定する引数が無いので、指示で形を伝える。守られる保証は無いので、出力は必ず検証する。 */
const OUTPUT_FORMAT = `出力は次の形の JSON だけにする。前後に説明文を付けず、コードブロックの記号（\`\`\`）でも囲まない。

{"proposals": {"<blockers の key>": {"answer": "<回答案>", "rationale": "<根拠>"}}}`;

/** COPILOT_GITHUB_TOKEN は Copilot 専用の認証なので残す。COPILOT_ALLOW_ALL は、ツールを確認なしで使えるようにするので除く。 */
function childEnv(home: string): NodeJS.ProcessEnv {
  const env = envWithoutGitHubTokens({ keepCopilot: true });
  delete env.COPILOT_ALLOW_ALL;
  env.COPILOT_HOME = home;
  return env;
}

/** Copilot CLI をツールなしで呼び、ブロッカーの回答案を作る。 */
async function proposeWithCopilot(input: ProposerInput, o: ProposeOptions): Promise<BlockerProposal[]> {
  const args = [
    "-s",
    "--available-tools=", // 空の指定で、すべてのツールが無効になる
    "--no-custom-instructions",
    "--disable-builtin-mcps",
    "--no-ask-user",
    "--disallow-temp-dir",
    "--no-auto-update",
    "--no-color",
    ...(o.model ? ["--model", o.model] : []),
  ];
  // -p を付けると stdin が無視されるので、指示と入力をまとめて stdin で渡す
  const stdin = `${INSTRUCTIONS}\n\n${OUTPUT_FORMAT}\n\n入力:\n${inputJson(input)}\n`;
  const stdout = await runCopilot(o.bin, args, stdin, o.timeoutMs);
  const output = parseJson("copilot", stdout);
  const duplicated = duplicateProposalKey(stdout);
  if (duplicated !== undefined) throw new InvalidOutputError(`blockerId が重複しています: ${idOfKey(duplicated, input.blockers)}`);
  return checkProposals(output, input.blockers);
}

/** オーケストレーターの作業ディレクトリのファイルも、ユーザーの Copilot の設定も読ませずに動かす。 */
async function runCopilot(bin: string, args: string[], stdin: string, timeoutMs: number): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "copilot-proposer-"));
  try {
    const cwd = join(dir, "work");
    const home = join(dir, "home");
    mkdirSync(cwd);
    mkdirSync(home);
    return await runCli({ name: "copilot", bin, args, stdin, cwd, env: childEnv(home), timeoutMs, killTree: true });
  } finally {
    // 止めた直後のプロセスが COPILOT_HOME に書いていることがあるので、消せなければやり直す
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

/** 引数は common.ts の runProposer。終了コードを返す */
export const copilot = (argv: string[]) => runProposer("copilot", argv, proposeWithCopilot, (bin) => runCopilot(bin, ["--no-auto-update", "--version"], "", VERSION_TIMEOUT_MS));
