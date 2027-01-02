import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { addendumHeads, mergeIssueSpec, renderSpecAddendum } from "../src/orchestrator/proposal.js";

/* addendumHeads(番号) は、「確定事項」の見出しの書き出しを { ja, en } で返す */
const blocker = { id: "b1", kind: "spec_ambiguity", question: "上限は？", evidence: "", impact: "", options: [] } as const;
const answers = (head: string) => `${head}kaz29）\n\n### b1: q\n\n100\n`;
const merge = (file: string) => mergeIssueSpec({ file, previous: "前の本文\n", next: "新しい本文\n", issueNumber: 8 });

describe("確定事項の見出し", () => {
  it("日本語と英語の見出しがある", () => {
    const { ja, en } = addendumHeads(8);
    assert.match(ja, /^\n\n## 確定事項（Issue #8 \/ 承認: $/);
    assert.match(en, /^\n\n## [^\n]*Issue #8\b[^\n]*$/);
    assert.doesNotMatch(en, /[^\x20-\x7e\n]/, "英語の見出しは ASCII");
  });

  it("issue の本文が変わったとき、見出しがどちらの言語でも、確定事項を引き継ぐ", () => {
    const { ja, en } = addendumHeads(8);
    for (const added of [answers(ja), answers(en), answers(ja) + answers(en), answers(en) + answers(ja)]) {
      assert.equal(merge(`前の本文\n${added}`), `新しい本文\n${added}`);
      // コミットした後、記録する前に落ちた場合
      assert.equal(merge(`新しい本文\n${added}`), `新しい本文\n${added}`);
    }
  });

  it("別の issue の見出しや、ほかの追記があれば、引き継がない", () => {
    assert.equal(merge(`前の本文\n${answers(addendumHeads(9).en)}`), null);
    assert.equal(merge(`前の本文\n${answers(addendumHeads(80).en)}`), null);
    assert.equal(merge(`前の本文\n人の追記\n${answers(addendumHeads(8).en)}`), null);
    assert.equal(merge("前の本文\n\n\n## Notes\n"), null);
  });

  it("追記する見出しは、まだ訳さない", () => {
    const text = renderSpecAddendum({ issueNumber: 8, approvedBy: "kaz29", items: [{ blocker: { ...blocker, options: [] }, answer: "100" }] });
    assert.ok(text.startsWith(addendumHeads(8).ja), text);
  });
});
