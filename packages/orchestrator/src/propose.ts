import { claude } from "./proposer/claude-cli.js";
import { copilot } from "./proposer/copilot-cli.js";

const PROPOSERS = new Map(Object.entries({ claude, copilot }));

/** 同梱の回答案を作るコマンド。設定の proposer.command から呼ばれる。終了コードを返す */
export async function propose([name, ...args]: string[]): Promise<number> {
  const run = PROPOSERS.get(name ?? "");
  if (run) return run(args);
  console.error("usage: snpa propose <claude|copilot> [--check] [--model <名前>] [--timeout-ms <ms>]");
  return 1;
}
