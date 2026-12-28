/** 端末の表示を操作する制御文字と、文字の並びを入れ替える文字を取り除く。改行とタブは残す。AI の書いた文を端末に出すときに使う。 */
export const plainText = (text: string): string =>
  text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "");
