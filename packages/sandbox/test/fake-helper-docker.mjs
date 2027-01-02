/* テスト用の偽の docker。中継と出口のコンテナを、ホストの Node.js で動かす。
 * create で本体（-e の値）を覚え、start でそれを動かす。標準入力の設定は、宛先だけを差し替えて、そのまま渡す */
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.env.FAKE_DOCKER_DIR;
const args = process.argv.slice(2);
if (args[0] === "create") writeFileSync(join(dir, "source"), args[args.indexOf("-e") + 1]);
if (args[0] === "image") console.log("sha256:fake");
if (args[0] === "start") {
  const child = spawn(process.execPath, ["--input-type=module", "-e", readFileSync(join(dir, "source"), "utf8")], { stdio: ["pipe", "pipe", "inherit"] });
  let input = "";
  process.stdin.setEncoding("utf8").on("data", (d) => {
    if (input === null) return;
    input += d;
    if (!input.includes("\n")) return;
    const config = { ...JSON.parse(input), host: "127.0.0.1", port: 0 };
    if (config.upstream) config.upstream = "http://127.0.0.1:1"; // 外には出ない
    input = null;
    child.stdin.write(`${JSON.stringify(config)}\n`);
  });
  process.stdin.on("end", () => child.stdin.end());
  child.stdout.setEncoding("utf8").on("data", (d) => {
    const ready = /^ready (\d+)$/m.exec(d);
    if (ready) writeFileSync(join(dir, "port"), ready[1]);
    process.stdout.write(d);
  });
  child.on("close", (code) => process.exit(code ?? 1));
}
