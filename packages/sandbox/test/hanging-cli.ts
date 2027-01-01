/**
 * テスト用: 中断されるまで終わらないフローで CLI を動かす。HANG=1 なら中断にも応じない。
 * CLEANUP_UNTIL があれば、そのファイルができるまで後始末を続ける。LATE_SIGNAL があれば、main が終わった後、プロセスが終わる前に、そのシグナルを受ける。
 */
import { existsSync, writeFileSync } from "node:fs";
import { main } from "../src/cli.js";

if (process.env.PID_FILE) writeFileSync(process.env.PID_FILE, String(process.pid));
const code = await main(process.argv.slice(2), {
  heartbeatMs: 50,
  cancelGraceMs: process.env.CLEANUP_UNTIL ? 30_000 : 300,
  flow: (ctx) =>
    ctx.phase("test_impl", () =>
      new Promise((_, reject) => {
        setInterval(() => {}, 1_000);
        if (process.env.HANG) return;
        ctx.signal.addEventListener("abort", () => {
          console.log("コンテナを止めています"); // 本物のフローも、後始末の間に出力する
          const until = process.env.CLEANUP_UNTIL;
          const timer = setInterval(() => {
            if (until && !existsSync(until)) return;
            clearInterval(timer);
            ctx.emit({ type: "log", level: "info", message: "コンテナを止めた" });
            reject(new Error("container killed"));
          }, 50);
        });
      }),
    ),
});
if (process.env.LATE_SIGNAL) {
  process.kill(process.pid, process.env.LATE_SIGNAL);
  await new Promise((r) => setTimeout(r, 200)); // 受け取りをやめていれば、この間に落ちる
}
process.exit(code);
