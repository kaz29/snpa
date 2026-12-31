import { plainText } from "./terminal.js";

/* issue の本文を指示書として使う（docs/issue-spec.md） */

/** 本文をコミットする場所。リポジトリ内の相対パス */
export const issueSpecPath = (issueNumber: number): string => `docs/specs/issue-${issueNumber}.md`;

/**
 * 本文の `spec: <パス>` の行を読む。行が無ければ null、行はあるがパスを読めなければ "invalid"。
 * 書き間違いを「行が無い」とみなすと、意図と違う本文で動いてしまう。
 */
export function parseSpecLine(body: string): { path: string } | "invalid" | null {
  const path = /^[ \t]*spec:[ \t]*(\S+)[ \t]*$/im.exec(body)?.[1];
  if (path) return { path };
  // コードブロックの yaml などにある `spec:` は、指示書の指定ではない
  const prose = body.replace(/^[ \t]*(```|~~~)[^]*?^[ \t]*\1/gm, "");
  return /^[ \t]*spec:/im.test(prose) ? "invalid" : null;
}

/** 本文を指示書の文にする。画面に見えないもの（HTML コメント、参照定義、見えない文字など）を除く。何も残らなければ空文字 */
export function issueSpecText(body: string): string {
  // 見えない文字で分けて、コメントに見えなくすることもできるので、先に除く
  const text = stripUnseen(plainText(body.replace(/\r\n?/g, "\n")));
  return text.trim() ? `${text.replace(/^(?:[ \t]*\n)+/, "").trimEnd()}\n` : "";
}

/** 行頭の、引用とリストの記号 */
const PREFIX = String.raw`(?:[ \t]*(?:>|[-*+]|\d{1,9}[.)]))*[ \t]*`;
const GAP = String.raw`[ \t]*(?:\n[ \t>]*)?`;
const NOT_BLANK = String.raw`(?!\n[ \t>]*\n)`;
const quoted = (open: string, close: string) => String.raw`${open}(?:${NOT_BLANK}(?:\\[^]|[^\\${open}${close}]))*${close}`;
/** `[名前]: 宛先 "題"`。段落の続きの行なら画面に見えるが、見分けずに除く */
const DEFINITION = new RegExp(
  String.raw`(${PREFIX})\[(?!\^[^\]\s]+\]:|\s*\])(?:${NOT_BLANK}(?:\\[^]|[^\[\]\\])){1,999}\]:${GAP}(?:<(?:\\.|[^<>\\\n])*>|[^\s<]\S*)` +
    String.raw`(?:(?:[ \t]+|[ \t]*\n[ \t>]*)(?:${quoted('"', '"')}|${quoted("'", "'")}|${quoted("\\(", "\\)")}))?[ \t]*(?=\n|$)`,
  "uy",
);
const FOOTNOTE = new RegExp(String.raw`(${PREFIX})\[\^([^\]\s]+)\]:`, "uy");
const FOOTNOTE_REF = /\[\^([^\]\s]+)\]/uy;
/** 処理命令、CDATA、宣言の始まり */
const MARKUP = /<(?:(\?)|(!\[CDATA\[)|![a-z])/iy;

const matchAt = (pattern: RegExp, text: string, at: number) => {
  pattern.lastIndex = at;
  return pattern.exec(text);
};

/**
 * コードの外の、画面に見えない書き方（HTML コメント、処理命令、宣言、参照定義、参照の無い脚注）を除く。
 * コードかどうかを確実に言えないときは、コードとみなさずに除く。
 * 見えない指示を残すより、見える例が欠けるほうが、質問や PR で気づける。
 */
function stripUnseen(text: string): string {
  let out = "";
  let inHtml = false; // コメントなどで始まった行。続きも HTML として扱われる
  let unsureUntil = -1; // 行をまたぐインラインコードがありうる段落の終わり
  const footnotes: Footnote[] = [];
  const refs = new Set<string>();
  const lineKind = blockReader();
  const nextComment = finder(text, /-->/g);
  const nextClose = { "?": finder(text, /\?>/g), "[": finder(text, /\]\]>/g), "!": finder(text, />/g) };
  const nextBlank = finder(text, /\n[ \t]*\n/g);
  for (let i = 0; i < text.length; ) {
    if (i === 0 || text[i - 1] === "\n") {
      const newline = text.indexOf("\n", i);
      const next = newline < 0 ? text.length : newline + 1;
      const kind = lineKind(text.slice(i, newline < 0 ? next : newline));
      if (kind === "code") {
        out += text.slice(i, next);
        i = next;
        continue;
      }
      inHtml = kind === "html";
      const definition = matchAt(DEFINITION, text, i);
      if (definition) {
        out += definition[1]!;
        i += definition[0].length;
        continue;
      }
      const footnote = matchAt(FOOTNOTE, text, i);
      if (footnote) {
        footnotes.push({ name: footnote[2]!.toLowerCase(), at: out.length + footnote[1]!.length, quoted: footnote[1]!.includes(">") });
        out += footnote[0];
        i += footnote[0].length;
        continue;
      }
    }
    if (text.startsWith("<!--", i)) {
      const close = nextComment(i + 2); // `<!-->` だけでも、コメントは閉じる
      // 文の途中のコメントは、段落をまたげない。またぐものは、画面にそのまま見える
      if (inHtml || close < nextBlank(i)) {
        i = Math.min(close + 3, text.length);
        continue;
      }
    }
    const markup = matchAt(MARKUP, text, i);
    if (markup && (inHtml || nextClose[markup[1] ? "?" : markup[2] ? "[" : "!"](i + 1) < nextBlank(i))) {
      // ブラウザは、どれも最初の `>` までを隠す。後ろは画面に見える
      i = Math.min(nextClose["!"](i + 1) + 1, text.length);
      continue;
    }
    const ref = matchAt(FOOTNOTE_REF, text, i);
    if (ref) refs.add(ref[1]!.toLowerCase());
    // エスケープした文字と、1 行の中で閉じるインラインコードは、まとめて写す
    let kept = inHtml ? text[i]! : /^(?:\\[^\n]|(`+)(?!`)[^\n]*?[^`\n]\1(?!`)|`+|[^])/u.exec(text.slice(i, i + 65_536))![0];
    if (kept[0] === "`") {
      const run = /^`+/.exec(kept)![0];
      if (i < unsureUntil) kept = run;
      else if (kept === run) unsureUntil = nextBlank(i); // 後の行の ` と対になると、そこから先のコードの範囲がずれる
    }
    out += kept;
    i += kept.length;
  }
  return dropFootnotes(out, footnotes, refs);
}

type Footnote = { name: string; at: number; quoted: boolean };

/** 参照の無い脚注と、同じ名前の 2 つ目からの脚注は、画面に出ない */
function dropFootnotes(text: string, footnotes: Footnote[], refs: Set<string>): string {
  let out = "";
  let from = 0;
  const seen = new Set<string>();
  for (const { name, at, quoted } of footnotes) {
    if (at < from) continue; // 除いた脚注の中
    const shown = refs.has(name) && !seen.has(name);
    seen.add(name);
    if (shown) continue;
    out += text.slice(from, at);
    from = footnoteEnd(text, at, quoted);
  }
  return out + text.slice(from);
}

/** 続きの行と、空行の後の字下げした段落までが脚注 */
function footnoteEnd(text: string, at: number, quoted: boolean): number {
  const eol = (from: number) => (text.indexOf("\n", from) + 1 || text.length + 1) - 1;
  let end = eol(at);
  let blank = false;
  for (let i = end + 1; i < text.length; ) {
    const next = eol(i);
    const line = text.slice(i, next);
    if (!line.trim()) blank = true;
    else {
      const starts = /^ {0,3}(?:#{1,6}(?:\s|$)|(?:[-*+]|1[.)])\s|```|~~~|\[\^[^\]\s]+\]:)/.test(line) || (!quoted && /^ {0,3}>/.test(line));
      if (!/^(?: {4}| {0,3}\t)/.test(line) && (blank || starts)) break;
      end = next;
    }
    i = next + 1;
  }
  return end;
}

/** 入れ子の深さの上限。細工した本文で時間をかけない */
const MAX_DEPTH = 100;

/**
 * 行を順に渡すと、その行がコードブロックか、HTML で始まるかを返す。
 * リストと引用の範囲を CommonMark と同じに数えないと、中の ``` がどこで閉じるかを間違える。
 */
function blockReader(): (line: string) => "code" | "html" | "text" {
  let boxes: { quote: boolean; width: number }[] = [];
  let fence: string | null = null;
  let para = false; // 前の行が段落
  return (raw) => {
    let line = expandTabs(raw);
    let depth = 0;
    for (const box of boxes) {
      const quote = box.quote && /^ {0,3}> ?/.exec(line);
      if (box.quote && !quote) break;
      const blank = !line.trim();
      if (!box.quote && !blank && line.search(/[^ ]/) < box.width) break;
      line = line.slice(quote ? quote[0].length : blank ? 0 : box.width);
      depth++;
    }
    if (fence && depth === boxes.length) {
      if (new RegExp(`^ {0,3}${fence[0]}{${fence.length},} *$`).test(line)) fence = null;
      return "code";
    }
    fence = null;
    const inside = boxes.slice(0, depth);
    let opened = false;
    while (inside.length < MAX_DEPTH) {
      const quote = /^ {0,3}> ?/.exec(line);
      const item = quote || /^ {0,3}([-*_])(?: *\1){2,} *$/.test(line) ? null : /^( {0,3}(?:[-*+]|(\d{1,9})[.)]))( +|$)(.*)$/.exec(line);
      if (!quote && !item) break;
      // 段落の途中では、空の項目と、1 以外で始まる番号はリストにならない
      if (item && para && !opened && depth === boxes.length && (!item[4] || (item[2] && Number(item[2]) !== 1))) break;
      const spaces = item && item[4] && item[3]!.length <= 4 ? item[3]!.length : 1;
      const width = quote ? quote[0].length : item![1]!.length + spaces;
      inside.push({ quote: Boolean(quote), width });
      line = line.slice(width);
      opened = true;
    }
    const wasPara = para && !opened;
    para = false;
    const mark = /^ {0,3}(?:(`{3,})[^`]*$|(~{3,}))/.exec(line);
    const html = /^ {0,3}<(?:!--|\?|![a-z]|!\[CDATA\[)/i.test(line);
    const blank = !line.trim();
    const plain = !blank && !mark && !html && !/^ {0,3}(?:#{1,6}(?: |$)|(?:=+|-+) *$|([-*_])(?: *\1){2,} *$)/.test(line);
    para = plain && (wasPara || !/^ {4}/.test(line));
    // 段落の続きの行は、字下げや > が足りなくても、リストや引用の中のまま
    if (!(wasPara && para)) boxes = inside;
    fence = mark?.[1] ?? mark?.[2] ?? null;
    return mark ? "code" : html ? "html" : "text";
  };
}

/** タブを、4 桁ごとの位置までの空白にする */
function expandTabs(line: string): string {
  if (!line.includes("\t")) return line;
  let out = "";
  for (const part of line.split(/(\t)/)) out += part === "\t" ? " ".repeat(4 - (out.length % 4)) : part;
  return out;
}

/** from 以降で最初に見つかる位置。無ければ Infinity。from は増えていくので、前の結果を使い回して、長い本文でも時間をかけない */
function finder(text: string, pattern: RegExp): (from: number) => number {
  let found = -1;
  return (from) => {
    if (found < from) {
      pattern.lastIndex = from;
      found = pattern.exec(text)?.index ?? Infinity;
    }
    return found;
  };
}
