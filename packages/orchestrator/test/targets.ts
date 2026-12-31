import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { EXIT_CODES, parseEventsJsonl, readStatus } from "@snpa/common";
import { setup, T, type Setup } from "./helpers.js";

/* 同じ e2e（e2e-cases.ts）を動かす相手（docs/contract-test.md） */

export interface E2eTarget {
  name: string;
  setup: typeof setup;
  /** テストの終わりに、失敗しても呼ぶ。後始末の失敗で元の失敗を隠さないよう、finally ではなく t.after で呼ぶ */
  teardown(s: Setup): void | Promise<void>;
  /** 指示書を読むか。偽 sandbox は読まない */
  readsSpec: boolean;
  /** 無応答とみなす時間。実 CLI は、コンテナの用意中は何も書かない */
  stallTimeoutMs: number;
  /** 1 件の制限時間 */
  timeoutMs: number;
  /** 同時に動かす件数 */
  concurrency: number;
  /** 出力に残ってはいけない値 */
  secrets: string[];
}

// 無応答は起動した時点から数える。短いと、CI が混んで起動が遅れたとき、最初の status.json を書く前に止めてしまう
export const fakeSandbox: E2eTarget = {
  name: "偽sandbox", setup, teardown: () => {}, readsSpec: false, stallTimeoutMs: 6_000, timeoutMs: T.timeout, concurrency: 1, secrets: [],
};

/** sandbox の出力が契約どおりか確かめる。どの相手でも、テストの終わりに呼ぶ */
export function assertContract(s: Setup, secrets: string[]): void {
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

    for (const e of readdirSync(out, { withFileTypes: true })) {
      if (!e.isFile()) continue;
      const text = readFileSync(join(out, e.name), "utf8");
      for (const secret of secrets) assert.ok(!text.includes(secret), `${runId}: ${e.name} に認証情報がある`);
    }
  }
}
