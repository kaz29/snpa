import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { indentRest, plainText } from "../src/index.js";

describe("plainText", () => {
  it("エスケープシーケンスを取り除く", () => {
    assert.equal(plainText("\x1b[2J\x1b[1;31m赤\x1b[0m\x1b[?25l"), "赤");
    // CSI 以外は ESC と BEL だけを取り除く。残った文字は、ただの文字として表示される
    assert.equal(plainText("\x1b]0;題名\x07\x1bc"), "]0;題名c");
    // 取り除いた後の文字がつながって、新しいシーケンスになることはない
    assert.equal(plainText("\x1b\x1b[0m[2J"), "[2J");
  });
  it("C0 と C1 の制御文字を取り除き、改行とタブは残す", () => {
    assert.equal(plainText("a\x00\x08\r\x7fb\u0085\u009b1m\u009d\n\tc"), "ab1m\n\tc");
  });
  it("双方向制御文字を取り除く", () => {
    assert.equal(plainText("a\u061c\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069b"), "ab");
  });
  it("端末に見えないまま、AI には読める文字を取り除く", () => {
    const hidden = [..."abc"].map((c) => String.fromCodePoint(0xe0000 + c.charCodeAt(0))).join("");
    assert.equal(plainText(`a${hidden}\u200b\u2060\u2064\u2028\u2029\ufeffb`), "ab");
  });
  it("ふつうの文は変えない", () => {
    const text = "日本語 [b1] 100% — “引用” 👨‍👩‍👧 עברית 葛\u{e0100} می\u200cخواهم";
    assert.equal(plainText(text), text);
  });
});

it("indentRest: 前後の空白を除き、2 行目以降を字下げする", () => {
  assert.equal(indentRest("\n1\n[b2] 2\n\n3\n", 4), "1\n    [b2] 2\n    \n    3");
});
