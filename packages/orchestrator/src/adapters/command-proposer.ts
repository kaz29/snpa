import { spawn } from "node:child_process";
import { z } from "zod";
import type { BlockerProposal, Proposer } from "../orchestrator/ports.js";

const Output = z.array(z.object({ blockerId: z.string(), answer: z.string(), rationale: z.string().default("") }));

/**
 * 外部コマンド（claude -p を呼ぶラッパー等）でブロッカー解消案を作るアダプタ。
 * stdin に { issue, blockers, specText } の JSON を渡し、stdout の JSON 配列を読む。
 */
export class CommandProposer implements Proposer {
  /** env は、コマンドに渡す環境変数。省略すれば process.env */
  constructor(private readonly o: { command: string[]; timeoutMs: number; env?: NodeJS.ProcessEnv }) {}

  propose(input: Parameters<Proposer["propose"]>[0]): Promise<BlockerProposal[]> {
    return new Promise((resolve, reject) => {
      const [cmd, ...args] = this.o.command;
      const child = spawn(cmd!, args, { env: this.o.env, stdio: ["pipe", "pipe", "pipe"] });
      let out = "";
      let err = "";
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`proposer timeout (${this.o.timeoutMs}ms)`));
      }, this.o.timeoutMs);
      child.stdout.on("data", (b) => (out += b));
      child.stderr.on("data", (b) => (err += b));
      child.on("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code !== 0) return reject(new Error(`proposer exited ${code}: ${err.slice(0, 500)}`));
        try {
          resolve(Output.parse(JSON.parse(out)));
        } catch (e) {
          reject(new Error(`proposer output invalid: ${(e as Error).message}`));
        }
      });
      child.stdin.on("error", () => {}); // 入力を読まずに終了した場合。理由は close / error で報告する
      child.stdin.end(JSON.stringify(input));
    });
  }
}
