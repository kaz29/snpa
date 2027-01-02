import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { defineE2e } from "./e2e-cases.js";
import { T, attemptsOf, body, settle, setup } from "./helpers.js";
import { fakeSandbox } from "./targets.js";

defineE2e(fakeSandbox);

describe("実 CLI では起こせない、契約に合わない出力（偽sandbox）", () => {
  it("終了コード 10 でも retryable: false なら再試行しない（#6）", T, async () => {
    const s = setup();
    s.tracker.add({ number: 51, title: "[fatal10]", body, labels: ["ai:ready"] });
    await settle(s.orch);
    assert.deepEqual(s.tracker.labelsOf("51"), ["ai:failed"]);
    assert.equal(attemptsOf(s, 51), 1);
  });
});
