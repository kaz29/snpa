/*
 * AI が書いた Markdown を、PR の本文にそのまま書ける形にする（docs/finalize.md「PR」）。
 * コードの中は変えない。外は、通知、参照、HTML、画像、見出しが働かないようにする。
 * どこがコードかを GitHub と違って読むと、守りを抜けられる。そのため、箇条書きと引用の入れ子は CommonMark のとおりに追い、
 * 迷うもの（行をまたぐインラインコード、表、リンク）は働かない形にする。
 */

type Container = { quote: true } | { quote: false; width: number; empty: boolean };
type Leaf = null | "paragraph" | "indented" | { fence: string };

const QUOTE = /^ {0,3}> ?/;
const ITEM = /^( {0,3})([-+*]|\d{1,9}[.)])( +|$)/;
const FENCE = /^ {0,3}(?:(`{3,})[^`]*|(~{3,})[^]*)$/;
const THEMATIC = /^ {0,3}([-*_])(?: *\1){2,} *$/;
const HEADING = /^( {0,3})(#{1,6}(?:[ \t]|$))/;
/** 前の行を見出しにする下線 */
const UNDERLINE = /^ {0,3}(?:=+|-+)[ \t]*$/;
/** 表の区切りの行。表があると、インラインコードの中の | でもセルが分かれる */
const DELIMITER = /^(?=[^-]*-)[ \t|:-]+$/;
/** Markdown の空白は半角空白とタブだけ。全角空白だけの行は、空行にならない */
const BLANK = /^[ \t]*$/;

export function inertMarkdown(markdown: string): string {
  let stack: Container[] = [];
  let leaf = null as Leaf;
  const out: string[] = [];

  // 垂直タブと改ページは、場所によって空白かどうかが変わるので、空白にそろえる
  for (const line of markdown.replace(/[\v\f]/g, " ").split(/\r\n?|\n/)) {
    const spaced = expandTabs(line);
    let pos = 0;
    let matched = 0;
    for (; matched < stack.length; matched++) {
      const c = stack[matched]!;
      const rest = spaced.slice(pos);
      if (c.quote) {
        const m = rest.match(QUOTE);
        if (!m) break;
        pos += m[0].length;
      } else if (BLANK.test(rest)) {
        if (c.empty) break;
        pos = spaced.length;
      } else if (indentOf(rest) >= c.width) {
        pos += c.width;
        c.empty = false;
      } else break;
    }
    let rest = spaced.slice(pos);

    if (matched === stack.length && typeof leaf === "object" && leaf) {
      const close = rest.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/)?.[1];
      if (close && close[0] === leaf.fence[0] && close.length >= leaf.fence.length) leaf = null;
      out.push(line);
      continue;
    }
    if (matched === stack.length && leaf === "indented") {
      if (BLANK.test(rest) || indentOf(rest) >= 4) {
        out.push(line);
        continue;
      }
      leaf = null;
    }

    if (matched < stack.length) {
      // 段落の続きの行は、記号や字下げが足りなくても、同じ入れ子にとどまる
      // 見出しと下線は、無効にすると段落の続きになるので、ここでは区切りと見なさない
      const lazy = leaf === "paragraph" && !BLANK.test(rest) && (UNDERLINE.test(rest) || !(QUOTE.test(rest) || ITEM.test(rest) || FENCE.test(rest) || THEMATIC.test(rest)));
      if (lazy) {
        out.push(spaced.slice(0, pos) + textLine(rest));
        continue;
      }
      stack = stack.slice(0, matched);
      leaf = null;
    }

    for (;;) {
      const quote = rest.match(QUOTE);
      if (quote) {
        stack.push({ quote: true });
        pos += quote[0].length;
      } else {
        const item = !THEMATIC.test(rest) && !UNDERLINE.test(rest) && rest.match(ITEM);
        if (!item) break;
        const [all, indent, marker, spaces] = item as unknown as [string, string, string, string];
        const empty = all.length === rest.length;
        // 段落を中断できるのは、中身のある箇条書きと、1 で始まる番号だけ
        if (leaf === "paragraph" && (empty || (/\d/.test(marker) && parseInt(marker, 10) !== 1))) break;
        const width = empty || spaces.length >= 5 ? indent.length + marker.length + 1 : all.length;
        stack.push({ quote: false, width, empty });
        pos += Math.min(width, rest.length);
      }
      leaf = null;
      rest = spaced.slice(pos);
    }

    const prefix = spaced.slice(0, pos);
    if (BLANK.test(rest)) {
      leaf = null;
      out.push(prefix + rest);
      continue;
    }
    if (leaf !== "paragraph" && indentOf(rest) >= 4) {
      leaf = "indented";
      out.push(line);
      continue;
    }
    const fence = rest.match(FENCE);
    if (fence) {
      leaf = { fence: fence[1] ?? fence[2]! };
      out.push(line);
      continue;
    }
    if (THEMATIC.test(rest) && !UNDERLINE.test(rest)) {
      leaf = null;
      out.push(prefix + rest);
      continue;
    }
    leaf = "paragraph";
    out.push(prefix + textLine(rest));
  }

  // 閉じていないコードブロックは閉じる。後ろに続く文を巻き込まないため
  if (typeof leaf === "object" && leaf) out.push(prefixOf(stack) + leaf.fence);
  return out.join("\n");
}

const prefixOf = (stack: Container[]) => stack.map((c) => (c.quote ? "> " : " ".repeat(c.width))).join("");

/** 段落になる行。見出し、下線、表の区切りは、記号の前に \ を付けて無効にする */
const textLine = (rest: string) => (UNDERLINE.test(rest) || DELIMITER.test(rest) ? rest.replace(/[^ ]/, "\\$&") : inline(rest.replace(HEADING, "$1\\$2")));

const indentOf = (s: string) => s.length - s.replace(/^ +/, "").length;

/** 行頭の記号と字下げの中のタブを、4 桁ごとの空白にする */
function expandTabs(line: string): string {
  const head = line.match(/^[ \t>*+\-\d.)]*/)![0];
  let out = "";
  for (const ch of head) out += ch === "\t" ? " ".repeat(4 - (out.length % 4)) : ch;
  return out + line.slice(head.length);
}

/** コードブロックではない 1 行を、働かない形にする */
function inline(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; ) {
    let c = text[i]!;
    if (c === "`") {
      const run = text.slice(i).match(/^`+/)![0];
      const after = i + run.length;
      const close = [...text.slice(after).matchAll(/`+/g)].find((m) => m[0].length === run.length);
      if (close) {
        // 直前の URL の自動リンクは ` まで取り込むので、空のコメントで区切る
        if (/(?::\/\/|www\.)[^ \t]*$/i.test(text.slice(0, i))) out += "<!-- -->";
        const end = after + close.index + run.length;
        out += text.slice(i, end);
        i = end;
      } else {
        // 閉じていない ` は、ほかの行の ` と組にならないようにする
        out += "\\`".repeat(run.length);
        i = after;
      }
      continue;
    }
    let escaped = false;
    if (c === "\\" && /[!-/:-@[-`{-~]/.test(text[i + 1] ?? "")) {
      escaped = true;
      c = text[++i]!;
    }
    if (c === "<") out += "&lt;";
    else if (c === "[" || c === "]") out += `\\${c}`;
    else if (c === "&" && !escaped && /^&(?:#\d+|#x[0-9a-f]+|[a-z][a-z0-9]*);/i.test(text.slice(i))) out += "&amp;"; // &#64; は @ と表示され、通知になる
    else out += (escaped ? "\\" : "") + c + (refers(text, i) ? "<!-- -->" : "");
    i++;
  }
  return out;
}

/** text[i] の直後で離さないと、通知か参照になる */
function refers(text: string, i: number): boolean {
  const c = text[i]!;
  const next = text[i + 1] ?? "";
  // URL の中の \ は文字として表示されるので、@ の前の \ は取り除かずに調べる
  if (c === "@") return /[A-Za-z0-9]/.test(next) && !/[A-Za-z0-9]$/.test(text.slice(0, i));
  const before = text.slice(0, i).replace(/\\$/, "");
  if (!/[#/-]/.test(c) || !/\d/.test(next)) return false;
  return c === "#" || (c === "-" && /GH$/i.test(before)) || (c === "/" && /\/(?:issues|pull|discussions)$/i.test(before));
}
