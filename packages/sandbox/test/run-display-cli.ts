/** テスト用: 表の種類の出来事を一通り起こして、質問で止まるフローで CLI を動かす。 */
import { main } from "../src/cli.js";

const code = await main(process.argv.slice(2), {
  flow: async (ctx) => {
    ctx.update({ loop: { current: 1, max: ctx.req.maxLoops } });
    await ctx.phase("test_impl", async () => ctx.emit({ type: "tests_ran", loop: 1, ok: false, command: "pnpm test", exitCode: 1 }));
    await ctx.phase("prod_impl", async () => {
      ctx.emit({ type: "tests_ran", loop: 1, ok: false, command: "pnpm test", exitCode: 2 });
      ctx.emit({ type: "tests_ran", loop: 1, ok: true, command: "pnpm test", exitCode: 0 });
      ctx.emit({ type: "log", level: "warn", message: "気になる点" });
      ctx.emit({ type: "log", level: "info", message: "通常の記録" });
    });
    return { state: "blocked", blockers: [{ id: "a", kind: "other", question: "上限は?", evidence: "", impact: "", options: [] }] };
  },
});
process.exit(code);
