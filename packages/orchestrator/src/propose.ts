import { t } from "@snpa/common";
import { claude } from "./proposer/claude-cli.js";
import { REMOVED_COPILOT } from "./proposer/removed.js";

const PROPOSERS = new Map(Object.entries({ claude }));

/** 同梱の回答案を作るコマンド。設定の proposer.command から呼ばれる。終了コードを返す */
export async function propose([name, ...args]: string[]): Promise<number> {
  const run = PROPOSERS.get(name ?? "");
  if (run) return run(args);
  console.error(name === "copilot" ? REMOVED_COPILOT : t("usage: snpa propose claude [--check] [--model <名前>] [--timeout-ms <ms>]", "usage: snpa propose claude [--check] [--model <name>] [--timeout-ms <ms>]"));
  return 1;
}
