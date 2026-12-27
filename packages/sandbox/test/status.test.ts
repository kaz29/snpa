import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Status } from "@agent-sandbox/common";
import { formatReport, isAlive, loadReport } from "../src/status.js";

const here = dirname(fileURLToPath(import.meta.url));
const BIN = resolve(here, "../bin/asbx.mjs");
const fixture = (name: string): Status => Status.parse(JSON.parse(readFileSync(resolve(here, `../../common/fixtures/status.${name}.json`), "utf8")));
const show = (over: Partial<Status> = {}, base = "succeeded", warnings: string[] = []) => formatReport({ status: { ...fixture(base), ...over }, warnings });
const asbx = (...args: string[]) => spawnSync(process.execPath, [BIN, ...args], { encoding: "utf8" });

/** runs/issue-1 の形のディレクトリを作る */
function runDir(status: string, events: object[] = []) {
  const dir = mkdtempSync(join(tmpdir(), "status-"));
  const out = join(dir, "out");
  mkdirSync(out);
  writeFileSync(join(out, "status.json"), status);
  if (events.length > 0) {
    const base = { schemaVersion: 1, runId: "issue-1", ts: "2026-12-12T09:00:00+09:00" };
    writeFileSync(join(out, "events.jsonl"), events.map((e, seq) => JSON.stringify({ ...base, seq, ...e })).join("\n") + "\n");
  }
  return { dir, out };
}
const warnEvent = (message: string) => ({ type: "log", level: "warn", message });
const started = { type: "run_started", stack: "node", maxLoops: 5 };

describe("status", () => {
  it("完了: PR とレビューの結果を表示する", () => {
    const text = show();
    assert.match(text, /^issue-123  完了しました（succeeded）$/m);
    assert.match(text, /フェーズ   push と PR の作成（ループ 2\/5）/);
    assert.match(text, /ai\/issue-123（0123456、push 済み）/);
    assert.match(text, /42 分 10 秒（12\/1\d \d\d:42 に終了）/);
    assert.match(text, /PR         https:\/\/github\.com\/example\/repo\/pull\/456/);
    assert.match(text, /最後のレビュー（承認）\n  指摘事項なし/);
    assert.doesNotMatch(text, /エラー|確認したいこと|警告/);
  });

  it("不明点: 質問、根拠、影響、すべての案を表示する", () => {
    const text = show({}, "blocked");
    assert.match(text, /確認したいこと（1 件）\n  1\. ページサイズの上限/);
    assert.match(text, /根拠: docs\/spec\/paging\.md/);
    assert.match(text, /影響: テストの境界値/);
    assert.match(text, /案:   最大100\/既定20 — 既存の一覧APIと揃える\n     案:   最大50/);
    assert.match(text, /この起動では push していません/);
  });

  it("上限と失敗: 残った指摘、エラーと再試行できるかを表示する", () => {
    assert.match(show({}, "loop_exceeded"), /上限で止まっています[^]*1 時間 5 分（[^]*必ず直す指摘が 3 件）\n  エラーハンドリング/);
    const error = { code: "PUSH_REJECTED", message: "1 行目\n2 行目", retryable: false };
    assert.match(show({ state: "failed", error, pushedSha: "abcdef0123" }), /abcdef0 まで push 済み[^]*エラー（PUSH_REJECTED、再試行しても直りません）\n  1 行目\n  2 行目/);
  });

  it("heartbeat が 2 分より古い実行中の run は、応答が無いと表示する", () => {
    const at = Date.parse("2026-12-12T09:00:00Z");
    const status: Status = { ...fixture("succeeded"), state: "running", finishedAt: null, heartbeatAt: new Date(at).toISOString() };
    assert.ok(isAlive(status, at + 119_000));
    assert.ok(!isAlive(status, at + 120_000));
    assert.match(formatReport({ status, warnings: [] }, at + 30_000), /実行中です（running）[^]*最後の更新は 30 秒前/);
    assert.match(formatReport({ status, warnings: [] }, at + 180_000), /応答がありません[^]*最後の更新は 3 分 0 秒前/);
  });

  it("端末の表示を操作する文字を取り除き、改行は残す", () => {
    const summary = "\x1b[2J\x1b[31m赤\x1b[0m\r上書き\x1b]0;題名\x07\u009b1m\u202e逆\n次の行";
    const text = show({ lastReview: { verdict: "approve", openFindings: 0, summary } }, "succeeded", ["\x1b[1A消す"]);
    assert.doesNotMatch(text, /[\x00-\x09\x0b-\x1f\x7f-\x9f\u202e]/);
    assert.match(text, /赤上書き/);
    assert.match(text, /\n  次の行/);
    assert.match(text, /- 消す/);
  });

  it("警告は直近の起動の分だけを読み、多ければ新しいものを表示する", () => {
    const status = JSON.stringify(fixture("succeeded"));
    const { dir } = runDir(status, [started, warnEvent("前の起動"), started, { type: "log", level: "info", message: "情報" }, warnEvent("push できません")]);
    assert.deepEqual(loadReport(dir).warnings, ["push できません"]);
    const many = show({}, "succeeded", Array.from({ length: 7 }, (_, i) => `w${i}`));
    assert.match(many, /警告（7 件。新しい 5 件だけを表示）\n  - w2\n/);
    assert.match(many, /- w6$/);
  });

  it("実プロセス: 読めれば状態によらず 0。無い、壊れている、引数の誤りは 30", () => {
    const { dir, out } = runDir(JSON.stringify(fixture("loop_exceeded")));
    for (const d of [dir, out]) {
      const r = asbx("status", d);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /^issue-124  /);
    }
    const cases: [string[], RegExp][] = [
      [["status", join(dir, "none")], /status\.json がありません/],
      [["status", runDir("{").dir], /壊れているか/],
      [["status", runDir('{"schemaVersion":1}').dir], /契約に合っていません/],
      [["status"], /usage/],
      [["status", dir, "extra"], /usage/],
      [["status", dir, "--stack", "x"], /usage/],
    ];
    for (const [args, message] of cases) {
      const r = asbx(...args);
      assert.equal(r.status, 30, args.join(" "));
      assert.match(r.stderr, message);
      assert.equal(r.stdout, "");
    }
  });
});
