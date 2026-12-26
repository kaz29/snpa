import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { Config } from "../src/orchestrator/config.js";
import { T, body, clock, dirOf, settle, setup, stateOf } from "./helpers.js";

const INTERVAL = 60_000;

/** 片付けのコマンドは、outputDir を記録するだけの偽物。fail があれば失敗する */
function prepare() {
  const c = clock();
  // outputDir の隣（run のディレクトリ）に記録する
  const script = 'd=$(dirname "$0"); echo x >> "$d/clean.log"; test ! -e "$d/fail"';
  const s = setup({ sandbox: { ...base(), cleanCommand: ["sh", "-c", script, "{outputDir}"], cleanIntervalMs: INTERVAL } }, { now: c.now });
  const count = (n: number) => {
    const p = join(dirOf(s, n), "clean.log");
    return existsSync(p) ? readFileSync(p, "utf8").trim().split("\n").length : 0;
  };
  const later = async () => {
    c.ms += INTERVAL;
    await settle(s.orch);
  };
  return { s, count, later };
}
const base = () => setup().config.sandbox;

describe("閉じた issue の片付け", () => {
  it("閉じた issue の run だけを 1 回片付け、開き直して起動したら、閉じたときにまた片付ける", T, async () => {
    const { s, count, later } = prepare();
    for (const number of [1, 2]) s.tracker.add({ number, body, labels: ["ai:ready"] });
    await settle(s.orch);
    await later();
    assert.deepEqual([count(1), count(2)], [0, 0], "開いている間は残す");

    s.tracker.issues.get("1")!.state = "closed";
    await settle(s.orch);
    assert.equal(count(1), 0, "間隔が空くまで調べない");
    await later();
    await later();
    assert.deepEqual([count(1), count(2)], [1, 0]);
    assert.equal(stateOf(s, 1).needsClean, false);
    assert.equal(stateOf(s, 1).status, "done");

    s.tracker.issues.get("1")!.state = "open";
    s.tracker.humanLabels("1", "ai:ready");
    await settle(s.orch);
    assert.equal(stateOf(s, 1).needsClean, true);
    s.tracker.issues.get("1")!.state = "closed";
    await later();
    assert.equal(count(1), 2);
  });

  it("片付けや issue の確認に失敗したら、次の機会にやり直す。再起動しても忘れない", T, async () => {
    const { s, count, later } = prepare();
    s.tracker.add({ number: 1, body, labels: ["ai:ready"] });
    await settle(s.orch);
    s.tracker.issues.get("1")!.state = "closed";
    writeFileSync(join(dirOf(s, 1), "fail"), "");
    await later();
    assert.equal(count(1), 1);
    assert.equal(stateOf(s, 1).needsClean, true);

    s.orch = s.make();
    s.orch.recover();
    s.tracker.failNext("getIssue", 1);
    await later();
    assert.equal(count(1), 1);
    rmSync(join(dirOf(s, 1), "fail"));
    await later();
    assert.equal(count(1), 2);
    assert.equal(stateOf(s, 1).needsClean, false);
  });

  it("cleanCommand に {outputDir} が無ければ設定エラー", () => {
    const { config } = setup();
    const r = Config.safeParse({ ...config, sandbox: { ...config.sandbox, cleanCommand: ["asbx", "clean"] } });
    assert.match(r.error?.issues[0]?.message ?? "", /outputDir/);
  });
});
