import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { ProcessRunner } from "../src/orchestrator/runner.js";
import { T, body, clock, dirOf, settle, setup, sleep, stateOf } from "./helpers.js";

const INTERVAL = 60_000;

/** 偽 CLI の clean は、run のディレクトリの clean.log に記録する。clean-fail があれば失敗する */
function prepare() {
  const c = clock();
  const s = setup({ sandbox: { cleanIntervalMs: INTERVAL } }, { now: c.now });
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
    writeFileSync(join(dirOf(s, 1), "clean-fail"), "");
    await later();
    assert.equal(count(1), 1);
    assert.equal(stateOf(s, 1).needsClean, true);

    s.orch = s.make();
    s.orch.recover();
    s.tracker.failNext("getIssue", 1);
    await later();
    assert.equal(count(1), 1);
    rmSync(join(dirOf(s, 1), "clean-fail"));
    await later();
    assert.equal(count(1), 2);
    assert.equal(stateOf(s, 1).needsClean, false);
  });
});

describe("片付けのコマンドの上限", () => {
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
    } catch {
      return false;
    }
    // 親を失って終了したプロセスは、片付けられるまでゾンビとして残ることがある
    try {
      return !/^\d+ \(.*\) Z/s.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
    } catch {
      return !existsSync("/proc/self/stat");
    }
  };

  // 上限（60 秒）は設定できないので、実際に待つ
  it("SIGTERM を無視する clean も、上限で子プロセスごと止める", { timeout: 120_000 }, async () => {
    const work = mkdtempSync(join(tmpdir(), "clean-"));
    const pidFile = join(work, "pids");
    const script = join(work, "clean.cjs");
    const ignore = `process.on("SIGTERM", () => {}); require("node:fs").appendFileSync(${JSON.stringify(pidFile)}, process.pid + "\\n"); setInterval(() => {}, 1000);`;
    // 止まらなかった場合も、テストの後に残り続けないように、時間で終わる
    const limit = "setTimeout(() => process.exit(0), 100_000);";
    writeFileSync(script, `${ignore}\n${limit}\nrequire("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(ignore + limit)}], { stdio: "inherit" });\n`);
    const runner = new ProcessRunner({ cli: [process.execPath, script], git: { userName: "o", userEmail: "o@o" }, stallTimeoutMs: 1_000, killGraceMs: 300, monitorIntervalMs: 50 });
    const pids = () => (existsSync(pidFile) ? readFileSync(pidFile, "utf8").split("\n").filter(Boolean).map(Number) : []);

    const started = Date.now();
    try {
      await assert.rejects(runner.clean(join(work, "out")));
      const took = Date.now() - started;
      assert.ok(took < 80_000, `上限で止まっていない（${took} ms）`);
      assert.equal(pids().length, 2);
      const deadline = Date.now() + 5_000;
      while (pids().some(alive) && Date.now() < deadline) await sleep(30);
      assert.deepEqual(pids().filter(alive), [], "clean の子プロセスが残っている");
    } finally {
      for (const pid of pids()) if (alive(pid)) process.kill(pid, "SIGKILL");
    }
  });
});
