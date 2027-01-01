/** テスト用: 中断されるまで終わらないフローで CLI を動かす。HANG=1 なら中断にも応じない。 */
import { writeFileSync } from "node:fs";
import { main } from "../src/cli.js";

if (process.env.PID_FILE) writeFileSync(process.env.PID_FILE, String(process.pid));
const code = await main(process.argv.slice(2), {
  heartbeatMs: 50,
  cancelGraceMs: 300,
  flow: (ctx) =>
    ctx.phase("test_impl", () =>
      new Promise((_, reject) => {
        setInterval(() => {}, 1_000);
        if (process.env.HANG) return;
        ctx.signal.addEventListener("abort", () => {
          console.log("コンテナを止めています"); // 本物のフローも、後始末の間に出力する
          setTimeout(() => {
            ctx.emit({ type: "log", level: "info", message: "コンテナを止めた" });
            reject(new Error("container killed"));
          }, 50);
        });
      }),
    ),
});
process.exit(code);
