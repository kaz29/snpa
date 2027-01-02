import assert from "node:assert/strict";
import { join } from "node:path";
import { it } from "node:test";
import { findUntranslated } from "../../common/test/untranslated.js";

it("cli に、t() を通していない日本語の文字列が無い", () => {
  assert.deepEqual(findUntranslated(join(import.meta.dirname, "../src")), []);
});
