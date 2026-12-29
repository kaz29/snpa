/** テストの結果の記録（docs/contract.md の tests_ran）。コンテナと git は偽物に替える */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { parseEventsJsonl } from "@snpa/common";
import { ImplLoop, type ImplLoopOptions } from "../src/impl-loop.js";

const COMMAND = "pnpm test";

/** 実装を始める前のテストを 1 回実行し、記録した出来事を返す */
async function baseline(code: number, timedOut = false) {
  const events: Record<string, unknown>[] = [];
  const logs: string[] = [];
  const loop = new ImplLoop({
    ctx: { req: { outputDir: mkdtempSync(join(tmpdir(), "result-")), git: { baseSha: "0123456" } }, emit: (e: Record<string, unknown>) => events.push(e), update: () => {} },
    sandbox: { restart: async () => {}, resetServices: async () => {}, assertServicesRunning: async () => {}, exec: async () => ({ code, timedOut, tail: "出力" }), depDirs: [] },
    tree: { phaseCommits: async () => [], stage: async () => [], revertFilters: async () => [], discardUnstaged: async () => {} },
    stack: { test: COMMAND },
    log: (m: string) => logs.push(m),
    warn: (m: string) => logs.push(m),
  } as unknown as ImplLoopOptions);
  const error = await loop.prepare().then(() => null, (e: { code?: string }) => e.code);
  return { events, logs, error };
}

const only = (events: Record<string, unknown>[]) => {
  assert.equal(events.length, 1, JSON.stringify(events));
  return events[0]!;
};

describe("テストの結果の記録", () => {
  it("成功: コマンドを tests_ran に入れ、結果を伝える log は出さない", async () => {
    const r = await baseline(0);
    assert.equal(r.error, null);
    const e = only(r.events);
    assert.deepEqual([e.type, e.loop, e.ok, e.command, e.timedOut ?? false], ["tests_ran", 0, true, COMMAND, false]);
    assert.doesNotMatch(r.logs.join("\n"), /test: (成功|失敗)/);
  });

  it("失敗: コマンドと終了コードを入れる", async () => {
    const r = await baseline(3);
    assert.equal(r.error, "BASELINE_TESTS_FAILED");
    const e = only(r.events);
    assert.deepEqual([e.ok, e.command, e.exitCode, e.timedOut ?? false], [false, COMMAND, 3, false]);
    assert.doesNotMatch(r.logs.join("\n"), /test: (成功|失敗)/);
  });

  it("時間切れ: 時間切れであることを入れ、終了コードは入れない", async () => {
    const r = await baseline(137, true);
    const e = only(r.events);
    assert.deepEqual([e.ok, e.command, e.timedOut, e.exitCode], [false, COMMAND, true, undefined]);
    assert.doesNotMatch(r.logs.join("\n"), /test: (成功|失敗)/);
  });

  it("足した項目は、読み戻しても残る。無い記録も読める", () => {
    const base = { schemaVersion: 1, runId: "issue-1", seq: 0, ts: "2026-12-29T00:00:00Z", type: "tests_ran", loop: 1, ok: false };
    const extra = [{ command: COMMAND, exitCode: 1 }, { command: COMMAND, timedOut: true }, {}];
    const { events, errors } = parseEventsJsonl(extra.map((x) => JSON.stringify({ ...base, ...x })).join("\n"));
    assert.deepEqual(errors, []);
    assert.deepEqual(events, extra.map((x) => ({ ...base, ...x })));
  });
});
