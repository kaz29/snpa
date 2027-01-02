import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import type { RunRequest } from "@snpa/common";
import { ProcessRunner, type RunExit, type RunHandle } from "../src/orchestrator/runner.js";

/* スリープから戻ったときの無応答の判定（docs/specs/issue-254.md）。スリープは、Date.now を進めて再現する */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const realNow = Date.now;
let skipped = 0;
const jump = (ms: number) => {
  skipped += ms;
  Date.now = () => realNow() + skipped;
};

const handles: RunHandle[] = [];
afterEach(async () => {
  for (const h of handles) h.cancel();
  await Promise.all(handles.splice(0).map((h) => h.done));
  Date.now = realNow;
  skipped = 0;
});

/** 何も書かずに動き続ける sandbox を起動し、監視が何回か確かめるまで待つ */
async function start(stallTimeoutMs: number) {
  const dir = mkdtempSync(join(tmpdir(), "stall-"));
  const script = join(dir, "idle.mjs");
  writeFileSync(script, "setInterval(() => {}, 1000); setTimeout(() => process.exit(1), 60_000);\n");
  const runner = new ProcessRunner({ cli: [process.execPath, script], git: { userName: "o", userEmail: "o@o" }, stallTimeoutMs, killGraceMs: 300, monitorIntervalMs: 20 });
  const handle = runner.start({ runId: "issue-1", outputDir: join(dir, "out") } as RunRequest);
  handles.push(handle);
  let exit: RunExit | undefined;
  void handle.done.then((e) => (exit = e));
  await sleep(200);
  return { handle, exit: () => exit };
}

describe("無応答の判定と、時計の飛び", { timeout: 60_000 }, () => {
  it("時計が 6 分進んでも、動いている run を止めない", async () => {
    const s = await start(5 * 60_000);
    jump(6 * 60_000);
    await sleep(500);
    assert.equal(s.exit(), undefined);
  });

  it("時計が何度進んでも、そのたびに数え直す", async () => {
    const s = await start(5 * 60_000);
    for (let i = 0; i < 3; i++) {
      jump(6 * 60_000);
      await sleep(200);
    }
    assert.equal(s.exit(), undefined);
  });

  it("時計が進んだ後も無応答が続けば、そこから数えて止める", async () => {
    const s = await start(2_000);
    const from = realNow();
    jump(6 * 60_000);
    const exit = await s.handle.done;
    assert.equal(exit.stalled, true);
    const waited = realNow() - from;
    assert.ok(waited >= 1_500, `戻ってから数え直す（${waited} ms で止めた）`);
  });

  it("前回の確認から 30 秒以上空いていれば数え直す", async () => {
    const s = await start(10_000);
    jump(31_000);
    await sleep(500);
    assert.equal(s.exit(), undefined);
  });

  it("空きが 30 秒より短ければ、今までどおり止める", async () => {
    const s = await start(10_000);
    const from = realNow();
    jump(20_000);
    const exit = await s.handle.done;
    assert.equal(exit.stalled, true);
    assert.ok(realNow() - from < 5_000, "数え直さない");
  });
});
