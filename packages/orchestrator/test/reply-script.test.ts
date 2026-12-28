import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { it } from "node:test";
import { readReplies, writeDraft, writeReceipt, writeReply, writeStop } from "@snpa/common";
import { TSX } from "./helpers.js";

const SCRIPT = resolve(import.meta.dirname, "../scripts/reply.ts");

/** 画面の消去、色、端末の題名、行頭への復帰、C1 の CSI、双方向制御文字を混ぜた文 */
const evil = (name: string) => `\x1b[2J\x1b[31m${name}\x1b[0m\r\x1b]0;題名\x07\u009b1m\u061c\u200e\u200f\u202e\u2066\n${name}の次の行`;
/** タブと改行を除く制御文字と、双方向制御文字 */
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;

it("scripts/reply.ts: 停止を表示し、検証してから回答を書く", () => {
  const root = mkdtempSync(join(tmpdir(), "reply-"));
  const dir = join(root, "issue-1");
  const createdAt = new Date().toISOString();
  const run = (...a: string[]) => {
    const r = spawnSync(TSX, [SCRIPT, root, ...a], { encoding: "utf8" });
    return { code: r.status, out: r.stdout + r.stderr };
  };
  const blockers = ["b1", "b2"].map((id) => ({ id, kind: "other" as const, question: `${id} は？` }));
  writeStop(dir, { runId: "issue-1", createdAt, kind: "blocked", message: "不明点", allowedActions: ["resume", "abort"], blockers });
  writeDraft(dir, { stopId: "001", createdAt, proposals: [{ blockerId: "b1", answer: "案1" }, { blockerId: "b2", answer: "" }] });

  assert.match(run().out, /issue-1 \/ 停止 001[\s\S]*b1 は？[\s\S]*案1/);
  const bad = run("issue-1", "resume", "--use-draft", "--by", "kaz29");
  assert.equal(bad.code, 1);
  assert.match(bad.out, /回答が空です: b2/);
  assert.equal(readReplies(dir).length, 0, "不正な回答は書かない");

  const ok = run("issue-1", "resume", "--use-draft", "--answer", "b2=x=y", "--instructions", "小さく", "--by", "kaz29");
  assert.equal(ok.code, 0, ok.out);
  const r = readReplies(dir)[0]!.reply;
  assert.ok(r.ok);
  assert.deepEqual(r.value.answers, [{ blockerId: "b1", answer: "案1" }, { blockerId: "b2", answer: "x=y" }]);
  assert.deepEqual([r.value.action, r.value.instructions, r.value.repliedBy], ["resume", "小さく", "kaz29"]);
  assert.match(run().out, /回答 001: 未処理/);
  assert.equal(run("issue-1", "abort", "--by", "kaz29").code, 0);
  assert.equal(readReplies(dir).length, 2);
});

it("scripts/reply.ts: 停止の内容にある制御文字を端末に出さない", () => {
  const root = mkdtempSync(join(tmpdir(), "reply-"));
  const createdAt = new Date().toISOString();
  const run = (...a: string[]) => spawnSync(TSX, [SCRIPT, root, ...a], { encoding: "utf8" });

  const dir = join(root, "issue-1");
  writeStop(dir, {
    runId: "issue-1",
    createdAt,
    kind: "blocked",
    message: evil("停止の説明"),
    allowedActions: ["resume", "abort"],
    blockers: [{ id: "b1", kind: "other", question: evil("質問"), evidence: evil("根拠"), impact: evil("影響"), options: [{ label: evil("選択肢"), description: evil("選択肢の説明") }] }],
  });
  writeDraft(dir, { stopId: "001", createdAt, proposals: [{ blockerId: "b1", answer: evil("回答案"), rationale: evil("理由") }] });
  const { replyId } = writeReply(dir, { runId: "issue-1", createdAt, stopId: "001", action: "abort", repliedBy: "kaz29" });
  writeReceipt(dir, { replyId, stopId: "001", processedAt: createdAt, result: "rejected", reason: evil("却下の理由") });

  // JSON として読めないときのエラーには、ファイルの中身の一部が入る
  const broken = join(root, "issue-2", "stops");
  mkdirSync(broken, { recursive: true });
  writeFileSync(join(broken, "001.json"), evil("壊れた停止"));

  const shown = run();
  assert.equal(shown.status, 0, shown.stderr);
  assert.doesNotMatch(shown.stdout, CONTROL);
  for (const name of ["停止の説明", "質問", "根拠", "影響", "選択肢", "選択肢の説明", "回答案", "理由", "却下の理由"]) {
    assert.match(shown.stdout, new RegExp(`\\n {4,}${name}の次の行\\s`), `${name}の文と改行は残す`);
  }
  assert.match(shown.stdout, /停止の記録を読めません: /);

  const unreadable = run("issue-2", "abort");
  assert.equal(unreadable.status, 1);
  assert.match(unreadable.stderr, /停止 001 の記録を読めません: /);
  assert.doesNotMatch(unreadable.stderr, CONTROL);
});

it("scripts/reply.ts: AI の文に、別の質問や停止があるように見せる行を作らせない", () => {
  const root = mkdtempSync(join(tmpdir(), "reply-"));
  const createdAt = new Date().toISOString();
  const forged = (name: string) => `${name}\n\n[b9] 偽の質問\n  回答案（推測を含みます）: 偽の案\n== issue-9 / 停止 009`;
  const dir = join(root, "issue-1");
  writeStop(dir, {
    runId: "issue-1",
    createdAt,
    kind: "blocked",
    message: forged("\n[b9] 説明"),
    allowedActions: ["resume", "abort"],
    blockers: [{ id: "b1", kind: "other", question: forged("質問"), evidence: forged("根拠"), impact: forged("影響"), options: [{ label: forged("選択肢"), description: forged("説明") }] }],
  });
  writeDraft(dir, { stopId: "001", createdAt, proposals: [{ blockerId: "b1", answer: forged("回答案"), rationale: forged("理由") }] });
  const lines = spawnSync(TSX, [SCRIPT, root], { encoding: "utf8" }).stdout.split("\n");
  assert.deepEqual(lines.filter((l) => /^(\[|==)/.test(l)), ["== issue-1 / 停止 001", "[b1] 質問"]);
  assert.deepEqual(lines.filter((l) => /^ {0,3}回答案/.test(l)), ["  回答案（推測を含みます）: 回答案"]);
});

it("scripts/reply.ts: 表示した文と同じ文を保存する", () => {
  const root = mkdtempSync(join(tmpdir(), "reply-"));
  const createdAt = new Date().toISOString();
  const dir = join(root, "issue-1");
  const blocker = (id: string) => ({ id, kind: "other" as const, question: "?", evidence: "", impact: "", options: [] });
  writeStop(dir, { runId: "issue-1", createdAt, kind: "blocked", message: "m", allowedActions: ["resume", "abort"], blockers: [blocker("b1"), blocker("b2")] });
  writeDraft(dir, { stopId: "001", createdAt, proposals: [{ blockerId: "b1", answer: evil("案"), rationale: "" }] });
  const resume = (...a: string[]) => spawnSync(TSX, [SCRIPT, root, "issue-1", "resume", "--use-draft", "--by", "kaz29", ...a], { encoding: "utf8" });

  assert.equal(resume("--answer", "b2=\x1b[2J\u202e").status, 1, "見える文字が無ければ、空の回答として断る");
  const r = resume("--answer", `b2=${evil("人の回答")}`, "--instructions", evil("指示"));
  assert.equal(r.status, 0, r.stderr);
  const [saved] = readReplies(dir);
  assert.ok(saved?.reply.ok);
  const { answers, instructions } = saved.reply.value;
  for (const text of [...answers.map((a) => a.answer), instructions!]) assert.doesNotMatch(text, CONTROL);
  assert.deepEqual(answers.map((a) => a.answer.split("\n")[1]), ["案の次の行", "人の回答の次の行"], "改行は残す");
});
