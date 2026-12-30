import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

test("ビルドしたアプリで、書いて読める", { timeout: 60_000 }, async () => {
  const port = 3123;
  const server = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "-p", String(port)], { stdio: "inherit" });
  try {
    const url = `http://localhost:${port}`;
    for (let i = 0; ; i++) {
      try {
        await fetch(`${url}/`);
        break;
      } catch (e) {
        if (i >= 100) throw e;
        await sleep(200);
      }
    }
    const post = await fetch(`${url}/api/notes`, { method: "POST", body: JSON.stringify({ body: "from-route" }) });
    assert.equal(post.status, 201);
    const page = await fetch(`${url}/`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /from-route/);
  } finally {
    server.kill();
  }
});
