import assert from "node:assert/strict";
import { join } from "node:path";
import { before, describe, it } from "node:test";
import { assertEnglish, node, TSX } from "../../common/test/english-check.js";

interface Seen {
  pending: { ja: string; en: string };
  bodies: Record<string, string>;
  errors: Record<string, string>;
  warnings: string[];
}

describe("英語の表示: PR", () => {
  let seen: Seen;
  before(async () => {
    const r = await node(["--import", TSX, join(import.meta.dirname, "english-pull-request-run.ts")]);
    assert.equal(r.code, 0, r.err);
    seen = JSON.parse(r.out) as Seen;
  });

  it("承認の前の本文は、英語の「実装中です」の行を置く", () => {
    assert.equal(seen.bodies["findings:early"], `Closes #1\n\n${seen.pending.en}\n`);
    assertEnglish(seen.bodies["findings:early"]!);
  });

  it("承認後に、仮の行が、英語の見出しのレビューの結果に置き換わる", () => {
    for (const name of ["findings", "empty", "long"]) {
      const body = seen.bodies[name]!;
      assertEnglish(body, name);
      assert.ok(!body.includes("snpa:pending"), body);
      assert.match(body, /^Closes #1\n\n## .*review/i, name);
    }
    const headings = seen.bodies.findings!.match(/^## .*$/gm)!;
    assert.equal(headings.length, 2, seen.bodies.findings);
    assert.match(headings[1]!, /finding/i);
    assert.match(headings[1]!, /\b2\b/, "件数");
    assert.match(seen.bodies.long!, /omit|truncat|too long/i, "長いので省いたことを示す");
  });

  it("PR を用意できないときの文と、警告が英語になる", () => {
    assert.deepEqual(Object.keys(seen.errors).sort(), ["forbidden", "notConfigured", "nothing", "refs", "unreachable"]);
    for (const [name, message] of Object.entries(seen.errors)) assertEnglish(message, name);
    assert.equal(seen.warnings.length, 2);
    for (const warning of seen.warnings) assertEnglish(warning);
    assert.match(seen.errors.refs!, /Contents/);
    assert.match(seen.errors.forbidden!, /GITHUB_TOKEN/);
    assert.match(seen.errors.notConfigured!, /GITHUB_TOKEN/);
  });
});
