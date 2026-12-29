/**
 * 取り除く文字: 制御文字（改行とタブを除く）、文字の並びを入れ替える文字、
 * 端末に見えないまま AI には読める文字（ゼロ幅の文字とタグ文字。人が見た文と AI に渡る文が違ってしまう）。
 * 絵文字や一部の言語の表示に要る ZWJ・ZWNJ・異体字セレクターは残す。
 */
const HIDDEN = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200b\u200e\u200f\u2028-\u202e\u2060-\u2069\ufeff\u{e0000}-\u{e007f}]/gu;

/** 端末の表示を操作する文字と、見えない文字を取り除く。改行とタブは残す。AI の書いた文を端末に出すときに使う。 */
export const plainText = (text: string): string => text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(HIDDEN, "");

/** 前後の空白を除き、2 行目以降を字下げする。AI の書いた文に、見出しや別の項目のように見える行を作らせない。 */
export const indentRest = (text: string, width: number): string => text.trim().replaceAll("\n", `\n${" ".repeat(width)}`);

/** 標準出力が端末か */
export const isTty = (): boolean => Boolean(process.stdout.isTTY);

/** 端末にだけ色を付ける。NO_COLOR があれば付けない */
export const useColor = (): boolean => isTty() && process.env.NO_COLOR === undefined;

/** シェルにそのまま貼れる形にする */
export const shellQuote = (s: string): string => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`);
