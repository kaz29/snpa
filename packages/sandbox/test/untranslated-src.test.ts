import assert from "node:assert/strict";
import { join } from "node:path";
import { it } from "node:test";
import { findUntranslated } from "../../common/test/untranslated.js";

it("sandbox に、t() を通していない日本語の文字列が無い（AI への指示文は除く）", () => {
  assert.deepEqual(findUntranslated(join(import.meta.dirname, "../src"), { exclude: ["impl-prompts.ts"] }), []);
});
