import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { it } from "node:test";
import { readReplies, writeDraft, writeStop } from "@agent-sandbox/common";
import { TSX } from "./helpers.js";

const SCRIPT = resolve(import.meta.dirname, "../scripts/reply.ts");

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
