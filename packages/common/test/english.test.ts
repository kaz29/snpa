import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import { assertEnglish, node, TSX } from "./english-check.js";
import { findUntranslated } from "./untranslated.js";

describe("common の多言語対応", () => {
  it("t() を通していない日本語の文字列が無い", () => {
    assert.deepEqual(findUntranslated(join(import.meta.dirname, "../src")), []);
  });

  it("英語のとき、検証、記録の読み取り、issue の本文、shim の文が英語になる", async () => {
    const r = await node(["--import", TSX, join(import.meta.dirname, "english-messages.ts")]);
    assert.equal(r.code, 0, r.err);
    const messages = JSON.parse(r.out) as Record<string, string>;
    assert.equal(Object.keys(messages).length, 20, r.out);
    for (const [name, message] of Object.entries(messages)) {
      assert.ok(message, name);
      assertEnglish(message, name);
    }
    assert.match(messages.stop!, /blocked/);
    assert.match(messages.reply!, /repliedBy/);
    assert.match(messages.loopStart!, /maxLoops/);
    assert.match(messages.notJson!, /status\.json[^]*JSON/);
    assert.match(messages.closed002!, /002[^]*003/);
    assert.match(messages.hidden!, /3[^]*5/, "行の番号");
  });
});
