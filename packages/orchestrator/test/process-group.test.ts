import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { sleep } from "./helpers.js";

/* 端末を閉じたとき（SIGHUP）の、別のプロセスグループで動かしたコマンドの扱い */

const MODULE = new URL("../src/orchestrator/process-group.ts", import.meta.url).href;

/** runGroup で、終わらないコマンドを動かすプロセス。コマンドは、SIGTERM が届くと file に term と書いて終わる */
async function start(prelude: string) {
  const file = join(mkdtempSync(join(tmpdir(), "group-")), "log");
  const command = `const { appendFileSync: a } = require("node:fs"); process.on("SIGTERM", () => { a(process.argv[1], "term\\n"); process.exit(0); }); a(process.argv[1], "start\\n"); setInterval(() => {}, 1000)`;
  const code = `
    import { runGroup } from ${JSON.stringify(MODULE)};
    ${prelude}
    runGroup(process.execPath, ["-e", ${JSON.stringify(command)}, ${JSON.stringify(file)}], { timeoutMs: 60_000, timeoutError: () => new Error("timeout"), exitSignal: "SIGTERM" }).catch(() => {});
  `;
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code], { cwd: import.meta.dirname, stdio: ["ignore", "pipe", "inherit"] });
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  const closed = new Promise<void>((done) => child.on("close", () => done()));
  const log = () => (existsSync(file) ? readFileSync(file, "utf8") : "");
  const until = async (cond: () => boolean) => {
    const deadline = Date.now() + 20_000;
    while (!cond() && Date.now() < deadline) await sleep(20);
  };
  await until(() => log() === "start\n");
  assert.equal(log(), "start\n");
  return { child, closed, log, until, output: () => output };
}

describe("別のプロセスグループのコマンドと SIGHUP", { concurrency: true, timeout: 60_000 }, () => {
  it("ほかに SIGHUP を受ける処理が無ければ、コマンドを止めて、SIGHUP で終わる", async () => {
    const p = await start("");
    p.child.kill("SIGHUP");
    await p.closed;
    assert.equal(p.child.signalCode, "SIGHUP");
    await p.until(() => p.log() !== "start\n");
    assert.equal(p.log(), "start\nterm\n");
  });

  it("後始末をする処理がほかにあれば、それが終わるまでコマンドを止めず、SIGHUP も送り直さない", async () => {
    const p = await start(`
      let count = 0;
      process.on("SIGHUP", () => {
        if (++count > 1) return;
        setTimeout(() => { console.log(count); process.exit(0); }, 1_000);
      });
    `);
    p.child.kill("SIGHUP");
    await sleep(300); // 起きないことを確かめるので、後始末（1 秒）の途中まで待つ
    assert.equal(p.log(), "start\n", "後始末の間は止めない");
    await p.closed;
    assert.equal(p.child.exitCode, 0);
    assert.match(p.output(), /^1\n$/, "SIGHUP は 1 回だけ届く");
    await p.until(() => p.log() !== "start\n");
    assert.equal(p.log(), "start\nterm\n", "終わるときに止める");
  });
});
