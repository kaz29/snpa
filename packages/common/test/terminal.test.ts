import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { describe, it } from "node:test";
import { indentRest, plainText, shellQuote } from "../src/index.js";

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
  it("表示に影響しない文字を取り除く", () => {
    assert.equal(plainText("a\u00ad\u034f\u115f\u1160\u17b4\u180b\u180e\u206a\u206f\u2800\u3164\uffa0\ufff9\ufffb\u{1d173}\u{e0fff}b"), "ab");
  });
  it("異体字セレクターは、絵文字か漢字の直後の 1 個だけを残す", () => {
    assert.equal(plainText("葛\u{e0100}\u{e0151}\ufe01❤\ufe0f\ufe0f 1\ufe0f\u20e3 あ\ufe00a\u{e0100}"), "葛\u{e0100}❤\ufe0f 1\ufe0f\u20e3 あa");
    // 間の見えない文字を除いた後に、並びとして残らない
    assert.equal(plainText("葛\u{e0100}\u200b\u{e0151}\u200d\u{e0152}"), "葛\u{e0100}");
  });
  it("数字と記号の後の異体字セレクターは、囲み文字になるものだけを残す", () => {
    assert.equal(plainText("1\u{e0151}2\u{e0152}3\ufe0f4\ufe01#\ufe0f\u20e3*\ufe0f\u20e3 ❤\u{e0100}"), "1234#\ufe0f\u20e3*\ufe0f\u20e3 ❤");
  });
  it("ZWJ と ZWNJ は、文字をつなぐ 1 個だけを残す", () => {
    assert.equal(plainText("می\u200c\u200d\u200cخ a\u200db あ\u200d"), "میخ ab あ");
    assert.equal(plainText("❤\ufe0f\u200d🔥"), "❤\ufe0f\u200d🔥");
  });
  it("ふつうの文は変えない", () => {
    const text = "日本語 [b1] 100% — “引用” 👨‍👩‍👧 עברית 葛\u{e0100} می\u200cخواهم";
    assert.equal(plainText(text), text);
  });
});

it("indentRest: 前後の空白を除き、2 行目以降を字下げする", () => {
  assert.equal(indentRest("\n1\n[b2] 2\n\n3\n", 4), "1\n    [b2] 2\n    \n    3");
});

describe("shellQuote", () => {
  it("そのまま貼れる文字だけなら、囲まない", () => {
    const text = "/home/u_1/a-b.c,d:e@f%g+h=i";
    assert.equal(shellQuote(text), text);
  });
  it("空の文字列と、それ以外の文字があるものは、' で囲む", () => {
    assert.equal(shellQuote(""), "''");
    assert.equal(shellQuote("a b"), "'a b'");
    assert.equal(shellQuote("日本"), "'日本'");
    assert.equal(shellQuote("it's"), "'it'\\''s'");
  });
  it("シェルに貼ると、元の文字列になる", () => {
    for (const text of ["", "a b", "it's '' \"x\"", "$HOME `id` $(id) ; | & * ~ \\", "1\n2\t3"]) {
      assert.equal(execFileSync("sh", ["-c", `printf %s ${shellQuote(text)}`], { encoding: "utf8" }), text);
    }
  });
});
