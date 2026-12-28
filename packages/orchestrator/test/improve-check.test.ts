import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";

const SCRIPT = resolve(import.meta.dirname, "../../../.claude/skills/improve/check-draft.mjs");

/** 案件の run の記録を 1 件作る */
function project({ owner = "acme-corp", repo = "billing-app", stack = "acme-billing" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "improve-"));
  const dir = join(root, "runs", "issue-1");
  const work = join(dir, "work");
  for (const d of ["out", "stops", "work/src", "work/docs"]) mkdirSync(join(dir, d), { recursive: true });
  writeFileSync(join(work, "docs/invoice-rounding.md"), "# 請求書の端数\n\n消費税の端数は、明細ごとに切り捨ててから合計する。\n");
  writeFileSync(join(work, "src/InvoiceRounding.ts"), "export {};\n");
  writeFileSync(join(work, "package.json"), "{}\n");
  execFileSync("git", ["init", "-q", work]);
  execFileSync("git", ["-C", work, "add", "-A"]);
  writeFileSync(join(dir, "out", "request.json"), JSON.stringify({ runId: "issue-1", issue: { title: "請求書の端数処理" }, specPath: "docs/invoice-rounding.md", stack, github: { owner, repo } }));
  writeFileSync(join(dir, "stops", "001.json"), JSON.stringify({ message: "不明点があり、進められません。", blockers: [{ question: "海外の取引先への請求では、どの税率を使いますか？" }] }));
  return {
    dir,
    check(text: string) {
      const draft = join(root, "draft.md");
      writeFileSync(draft, text);
      const r = spawnSync(process.execPath, [SCRIPT, join(root, "runs"), draft], { encoding: "utf8" });
      return { code: r.status, out: r.stdout + r.stderr };
    },
  };
}

describe("improve スキルの check-draft", () => {
  it("案件の情報が無い案は通す。snpa 自身の言葉やファイル名は、記録にあっても問題にしない", () => {
    const r = project().check("仕様分析が質問で止まる割合が高い。run 5 件のうち 3 件。`packages/orchestrator/src/orchestrator/orchestrator.ts` の表示は「不明点があり、進められません。」。package.json は読まない。\n");
    assert.equal(r.code, 0, r.out);
  });

  it("リポジトリ、所有者、スタック、題名、ファイルの名前を見つける。大文字と小文字は区別しない", () => {
    const p = project();
    for (const word of ["acme-corp", "Billing-App", "acme-billing", "請求書の端数処理", "docs/invoice-rounding.md", "InvoiceRounding.ts"]) {
      const r = p.check(`再現手順: ${word} で動かす\n`);
      assert.equal(r.code, 1, word);
      assert.match(r.out, /1 行目/);
    }
  });

  it("指示書や質問から写した文を見つける。途中の改行や空白が違っていても見つける", () => {
    const p = project();
    for (const text of ["消費税の端数は、明細ごとに\n切り捨ててから合計する", "海外の取引先への請求では、どの税率を使いますか"]) {
      const r = p.check(`例:\n\n${text}\n`);
      assert.equal(r.code, 1, text);
      assert.match(r.out, /記録と同じ文/);
    }
  });

  it("手元のパス、メールアドレス、snpa 以外の GitHub の URL を見つける", () => {
    const p = project();
    for (const text of ["/Users/someone/runs", "/home/someone/x", "someone@example.com", "https://github.com/acme/x/pull/1"]) assert.equal(p.check(text).code, 1, text);
    assert.equal(p.check("https://github.com/kaz29/snpa/issues/146\n").code, 0);
  });

  it("snpa 自身の run の記録は公開済みなので、突き合わせない", () => {
    const r = project({ owner: "kaz29", repo: "snpa", stack: "snpa" }).check("snpa の InvoiceRounding.ts\n");
    assert.equal(r.code, 0, r.out);
  });

  it("記録を読めない、run が無い、使い方が違うときは、点検できたことにしない", () => {
    const p = project();
    writeFileSync(join(p.dir, "out", "request.json"), "{");
    assert.equal(p.check("何も無い\n").code, 2);
    assert.equal(spawnSync(process.execPath, [SCRIPT, mkdtempSync(join(tmpdir(), "improve-")), SCRIPT]).status, 2);
    assert.equal(spawnSync(process.execPath, [SCRIPT]).status, 2);
  });
});
