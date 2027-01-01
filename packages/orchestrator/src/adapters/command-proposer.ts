import { z } from "zod";
import type { BlockerProposal, Proposer } from "../orchestrator/ports.js";
import { runGroup } from "../orchestrator/process-group.js";

const Output = z.array(z.object({ blockerId: z.string(), answer: z.string(), rationale: z.string().default("") }));

/**
 * 外部コマンド（claude -p を呼ぶラッパー等）でブロッカー解消案を作るアダプタ。
 * stdin に { issue, blockers, specText } の JSON を渡し、stdout の JSON 配列を読む。
 */
export class CommandProposer implements Proposer {
  /** env は、コマンドに渡す環境変数。省略すれば process.env */
  constructor(private readonly o: { command: string[]; timeoutMs: number; env?: NodeJS.ProcessEnv }) {}

  /** コマンドは別のプロセスグループで動かす。時間切れと中断では、コマンドが起動したプロセスごと止める */
  async propose(input: Parameters<Proposer["propose"]>[0], signal?: AbortSignal): Promise<BlockerProposal[]> {
    const [cmd, ...args] = this.o.command;
    const { code, stdout, stderr } = await runGroup(cmd!, args, {
      env: this.o.env,
      input: JSON.stringify(input),
      timeoutMs: this.o.timeoutMs,
      timeoutError: () => new Error(`proposer timeout (${this.o.timeoutMs}ms)`),
      signal,
    });
    if (code !== 0) throw new Error(`proposer exited ${code}: ${stderr.slice(0, 500)}`);
    try {
      return Output.parse(JSON.parse(stdout));
    } catch (e) {
      throw new Error(`proposer output invalid: ${(e as Error).message}`);
    }
  }
}
