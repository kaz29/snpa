import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { defineE2e } from "../e2e-cases.js";
import { body, clock, dirOf, lastStop, reply, settle, sleep, stateOf, switchScenario } from "../helpers.js";
import { caches, resourcesOf, startRealTarget } from "./target.js";

const hasDocker = spawnSync("docker", ["version"], { stdio: "ignore" }).status === 0;
if (!hasDocker && !process.env.CI) {
  it("実 CLI の e2e", { skip: "Docker がありません" }, () => {}); // CI では省かず、下で失敗させる
} else {
  const { target, close } = await startRealTarget();
  after(close);
  defineE2e(target);

  describe("実行中の run を止める（実CLI）", () => {
    it("ai:running を外すとコンテナを残さずに止まり、resume で続けられる", { timeout: target.timeoutMs }, async () => {
      const c = clock();
      const s = target.setup({}, { now: c.now });
      try {
        s.tracker.add({ number: 71, title: "[hang]", body, labels: ["ai:ready"] });
        await s.orch.tick();
        const out = join(dirOf(s, 71), "out");
        const deadline = Date.now() + 60_000;
        while (resourcesOf(out).containers.length < 3 && Date.now() < deadline) await sleep(200);
        s.tracker.humanUnlabels("71", "ai:running");
        await s.orch.tick();
        c.ms += 10_000;
        await settle(s.orch);
        assert.deepEqual([s.tracker.labelsOf("71"), lastStop(s, 71).kind], [["ai:needs-human"], "needs_human"]);
        assert.deepEqual(resourcesOf(out).containers, []);
        switchScenario(s, 71, "[ok]");
        reply(s, 71);
        await settle(s.orch);
        assert.deepEqual(s.tracker.labelsOf("71"), ["ai:review"]);
      } finally {
        target.teardown(s);
      }
    });
  });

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
