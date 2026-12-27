import { readFileSync } from "node:fs";
import { z } from "zod";
import { CommandProposer } from "./adapters/command-proposer.js";
import { GitHubTracker } from "./adapters/github.js";
import { Config } from "./orchestrator/config.js";
import { GitOps } from "./orchestrator/git.js";
import { Orchestrator } from "./orchestrator/orchestrator.js";
import type { Logger } from "./orchestrator/ports.js";
import { ProcessRunner } from "./orchestrator/runner.js";
import { LegacyStateError } from "./orchestrator/state.js";

const configPath = process.argv[2];
if (!configPath) {
  console.error("usage: tsx src/main.ts <config.json>   (環境変数 GITHUB_TOKEN が必要)");
  process.exit(2);
}
const token = process.env.GITHUB_TOKEN;
if (!token) {
  console.error("GITHUB_TOKEN が未設定です");
  process.exit(2);
}

const parsed = Config.safeParse(JSON.parse(readFileSync(configPath, "utf8")));
if (!parsed.success) {
  console.error(`設定が不正です: ${configPath}\n${z.prettifyError(parsed.error)}`);
  process.exit(2);
}
const config = parsed.data;
if (!config.proposer) {
  console.error("config.proposer が未設定です（ブロッカー解消案を作るコマンド）");
  process.exit(2);
}

const log: Logger = (level, message, meta) =>
  console.log(JSON.stringify({ ts: new Date().toISOString(), level, message, ...meta }));

const orchestrator = new Orchestrator({
  config,
  tracker: new GitHubTracker({ owner: config.repo.owner, repo: config.repo.name, token, apiBase: config.repo.apiBase }),
  proposer: new CommandProposer({ command: config.proposer.command, timeoutMs: config.proposer.timeoutMs }),
  git: new GitOps(config.git),
  runner: new ProcessRunner({ ...config.sandbox, git: config.git }),
  log,
});

try {
  orchestrator.recover();
} catch (e) {
  if (!(e instanceof LegacyStateError)) throw e;
  console.error(e.message);
  process.exit(1);
}

let stopping = false;
let ticking: Promise<void> = Promise.resolve();
const tick = async () => {
  try {
    await orchestrator.tick();
  } catch (e) {
    log("error", "tick failed", { error: (e as Error).message });
  }
};
const loop = async () => {
  while (!stopping) {
    await (ticking = tick());
    await new Promise((r) => setTimeout(r, config.pollIntervalMs));
  }
};
const stop = async (sig: string) => {
  if (stopping) return; // sandbox の終了待ち。killGraceMs を過ぎれば SIGKILL されるので、必ず終わる
  stopping = true;
  log("info", `received ${sig}; stopping children`);
  // 処理中の tick は 3 秒だけ待つ（途中で終わっても、次の起動で続きから処理する）
  await Promise.all([orchestrator.shutdown(), Promise.race([ticking, new Promise((r) => setTimeout(r, 3_000))])]);
  process.exit(0);
};
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => void stop(sig));
void loop();
