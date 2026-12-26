import { text } from "node:stream/consumers";
import { parseArgs } from "node:util";
import { ProposerInput, proposeWithClaude } from "./adapters/claude-proposer.js";

// config.proposer.command から起動する。stdin に { issue, blockers, specText }、stdout に回答案の JSON 配列だけを出す。
try {
  const { values } = parseArgs({
    options: {
      model: { type: "string" },
      // config.proposer.timeoutMs（既定 5 分）より短くする。先に外側で止められると claude のプロセスが残る
      "timeout-ms": { type: "string", default: "240000" },
      "claude-bin": { type: "string", default: "claude" },
    },
  });
  const timeoutMs = Number(values["timeout-ms"]);
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) throw new Error("--timeout-ms は正の整数で指定してください");
  const input = ProposerInput.parse(JSON.parse(await text(process.stdin)));
  const proposals = await proposeWithClaude(input, { claudeBin: values["claude-bin"], timeoutMs, model: values.model });
  process.stdout.write(JSON.stringify(proposals) + "\n");
} catch (e) {
  console.error((e as Error).message);
  process.exitCode = 1;
}
