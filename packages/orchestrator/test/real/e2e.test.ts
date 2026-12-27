import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { defineE2e } from "../e2e-cases.js";
import { body, clock, dirOf, settle, stateOf } from "../helpers.js";
import { caches, resourcesOf, startRealTarget } from "./target.js";

const hasDocker = spawnSync("docker", ["version"], { stdio: "ignore" }).status === 0;
if (!hasDocker && !process.env.CI) {
  it("実 CLI の e2e", { skip: "Docker がありません" }, () => {}); // CI では省かず、下で失敗させる
} else {
  const { target, close } = await startRealTarget();
  after(close);
  defineE2e(target);

  describe("片付け（実CLI）", () => {
    it("issue が閉じたら、run のコンテナと専用 volume を消し、共通キャッシュは残す", { timeout: target.timeoutMs }, async () => {
      const c = clock();
      const s = target.setup({ sandbox: { cleanIntervalMs: 60_000 } }, { now: c.now });
      try {
        s.tracker.add({ number: 70, title: "[ok]", body, labels: ["ai:ready"] });
        await settle(s.orch);
        const out = join(dirOf(s, 70), "out");
        assert.equal(resourcesOf(out).volumes.length, 2, "依存と HOME は、再開に備えて残る");
        s.tracker.issues.get("70")!.state = "closed";
        c.ms += 60_000;
        await settle(s.orch);
        assert.deepEqual(resourcesOf(out), { containers: [], networks: [], volumes: [] });
        assert.equal(stateOf(s, 70).needsClean, false);
        assert.ok(caches().length > 0);
      } finally {
        target.teardown(s);
      }
    });
  });
}
