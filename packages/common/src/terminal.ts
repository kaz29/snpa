/**
 * 取り除く文字: 制御文字（改行とタブを除く）、文字の並びを入れ替える文字、
 * 端末に見えないまま AI には読める文字（ゼロ幅の文字やタグ文字など。人が見た文と AI に渡る文が違ってしまう）。
 * 絵文字や一部の言語の表示に要る ZWJ・ZWNJ・異体字セレクターは、下の 2 つで別に見る。
 */
const HIDDEN = /(?![\u200c\u200d\ufe00-\ufe0f\u{e0100}-\u{e01ef}])[\x00-\x08\x0b-\x1f\x7f-\x9f\u2028-\u202e\u2800\ufff9-\ufffb\p{Default_Ignorable_Code_Point}]/gu;
/**
 * 異体字セレクターは 256 種あり、並べると任意の文を隠して運べる。絵文字か漢字の直後の 1 個だけを残す。
 * U+E0100 からの 240 種は漢字だけに使う。数字と # と * は、囲み文字（1️⃣ など）になるときだけ残す。
 */
const STRAY_SELECTOR = /(?<!\p{Ideographic})[\u{e0100}-\u{e01ef}]|(?<![\p{Emoji}\p{Ideographic}])[\ufe00-\ufe0f]|(?<=[0-9#*])(?!\ufe0f\u20e3)[\ufe00-\ufe0f]/gu;
/** ZWJ と ZWNJ は、ASCII 以外の文字をつなぐ 1 個だけを残す。並べると、2 進数で文を運べる */
const STRAY_JOINER = /(?<![^\x00-\x7f\u200c\u200d])[\u200c\u200d]|[\u200c\u200d](?![^\x00-\x7f\u200c\u200d])/gu;

/** 端末の表示を操作する文字と、見えない文字を取り除く。改行とタブは残す。AI や issue から来た文を、端末や指示書に出すときに使う。 */
export const plainText = (text: string): string =>
  text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(HIDDEN, "").replace(STRAY_SELECTOR, "").replace(STRAY_JOINER, "");

/** 前後の空白を除き、2 行目以降を字下げする。AI の書いた文に、見出しや別の項目のように見える行を作らせない。 */
export const indentRest = (text: string, width: number): string => text.trim().replaceAll("\n", `\n${" ".repeat(width)}`);

/** 標準出力が端末か */
export const isTty = (): boolean => Boolean(process.stdout.isTTY);

/** 端末にだけ色を付ける。NO_COLOR があれば付けない */
export const useColor = (): boolean => isTty() && process.env.NO_COLOR === undefined;

/** シェルの 1 語になるように、常に ' で囲む */
export const singleQuote = (s: string): string => `'${s.replaceAll("'", "'\\''")}'`;

/** シェルにそのまま貼れる形にする。要らなければ囲まない */
export const shellQuote = (s: string): string => (/^[\w@%+=:,./-]+$/.test(s) ? s : singleQuote(s));

/** 出来事の表示に使う色。決まった値だけを付ける */
export const EVENT_COLOR = { blue: 34, green: 32, yellow: 33, red: 31, gray: 90 } as const;

/** 時:分:秒 */
export const clockTime = (d: Date): string => [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");

/** 時刻と記号の付いた 1 件。2 行目以降は、文の始まりに揃える。記号は 2 桁の幅で、記号の無い行も文の始まりを揃える */
export const eventText = (time: string, symbol: string, text: string): string => `${time} ${symbol || "  "} ${indentRest(text, time.length + 4)}`;

/** 行ごとに色を付ける */
export const colorLines = (text: string, color: number): string => text.split("\n").map((l) => `\x1b[${color}m${l}\x1b[39m`).join("\n");
