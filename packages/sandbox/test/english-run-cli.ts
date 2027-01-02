/** テスト用: FAKE_RUN の終わり方をするフローで CLI を動かす。渡す文は ASCII だけ */
import { main } from "../src/cli.js";
import type { Flow } from "../src/flow.js";
import { RunFailure } from "../src/flow.js";

const flow: Flow = async (ctx) => {
  ctx.update({ loop: { current: 1, max: ctx.req.maxLoops } });
  await ctx.phase("test_impl", async () => ctx.emit({ type: "tests_ran", loop: 1, ok: false, command: "pnpm test", exitCode: 1 }));
  await ctx.phase("prod_impl", async () => {
    ctx.emit({ type: "tests_ran", loop: 1, ok: true, command: "pnpm test", exitCode: 0 });
    ctx.emit({ type: "log", level: "warn", message: `careful \x1b[2J${process.env.GITHUB_TOKEN}` });
  });
  switch (process.env.FAKE_RUN) {
    case "blocked":
      return { state: "blocked", blockers: [{ id: "q1", kind: "other", question: "limit?", evidence: "e", impact: "i", options: [{ label: "a", description: "b" }] }] };
    case "loop_exceeded":
      return { state: "loop_exceeded" };
    case "failed":
      throw new RunFailure("X_FAILED", "boom", true);
    case "fatal":
      throw new RunFailure("X_FATAL", "boom", false);
    case "crash":
      throw new Error("crash");
    case "cancelled":
      process.kill(process.pid, "SIGINT");
      return new Promise((_, reject) => ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason)));
    default:
      return { state: "succeeded" };
  }
};
process.exit(await main(process.argv.slice(2), { flow }));
