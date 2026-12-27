import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { EXIT_CODES, parseEventsJsonl, readStatus } from "@agent-sandbox/common";
import { setup, type Setup } from "./helpers.js";

/* 同じ e2e（e2e-cases.ts）を動かす相手（docs/contract-test.md） */

export interface E2eTarget {
  name: string;
  setup: typeof setup;
}

export const fakeSandbox: E2eTarget = { name: "偽sandbox", setup };

/** sandbox の出力が契約どおりか確かめる。どの相手でも、テストの終わりに呼ぶ */
export function assertContract(s: Setup): void {
  const { runsRoot } = s.config;
  for (const runId of existsSync(runsRoot) ? readdirSync(runsRoot) : []) {
    const out = join(runsRoot, runId, "out");
    if (!existsSync(join(out, "request.json"))) continue; // sandbox を起動していない
    const status = readStatus(out);
    assert.ok(status, `${runId}: status.json が無いか、契約に合わない`);
    assert.equal(status.runId, runId);
    const { state, exitCode, error } = status;
    const expected = state === "running" ? null : state === "failed" ? (error?.retryable ? EXIT_CODES.failed_retryable : EXIT_CODES.failed_fatal) : EXIT_CODES[state];
    assert.equal(exitCode, expected, `${runId}: state（${state}）と exitCode が対応していない`);

    const { events, errors } = parseEventsJsonl(readFileSync(join(out, "events.jsonl"), "utf8"));
    assert.deepEqual(errors, [], `${runId}: events.jsonl に契約に合わない行がある`);
    assert.deepEqual(events.map((e) => e.seq), events.map((_, i) => i), `${runId}: seq が連番でない`);
    assert.ok(events.every((e) => e.runId === runId), `${runId}: 別の run のイベントが混ざっている`);
  }
}
