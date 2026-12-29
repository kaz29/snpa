/* PR の本文を、GitHub がどう読むかを大まかに調べる。テストに使う範囲の CommonMark だけを扱う */

const CONTAINER = /^(?:\s*(?:>|[-*+](?=\s)|\d{1,9}[.)](?=\s)))*\s*/;
const LIST_ITEM = /^\s*(?:[-*+]|\d{1,9}[.)])(?:\s|$)/;
const ATX = /^ {0,3}(?:(?:>|[-*+](?=\s)|\d{1,9}[.)](?=\s))\s*)*#{1,6}(?:\s|$)/;
const SETEXT = /^ {0,3}(?:=+|-+)\s*$/;

/** コードの外にある見出しの行と、コードを除いた本文（インラインコードは \u0001 にする） */
export function readMarkdown(markdown: string): { headings: string[]; prose: string } {
  const headings: string[] = [];
  const prose: string[] = [];
  let paragraph: string[] = [];
  let fence: { mark: string; indent: number; quoted: boolean } | null = null;
  let inList = false;
  let indented = false;
  const flush = () => {
    if (paragraph.length > 0) prose.push(withoutCodeSpans(paragraph.join("\n")));
    paragraph = [];
  };

  for (const line of markdown.split(/\r?\n/)) {
    const blank = line.trim() === "";
    if (fence) {
      // 箇条書きや引用の中のコードブロックは、そこを抜けると終わる
      const left = (fence.quoted && !/^\s*>/.test(line)) || (!blank && line.length - line.trimStart().length < fence.indent && !fence.quoted);
      if (!left) {
        const close = (fence.quoted ? line.replace(/^\s*(?:>\s?)+/, "") : line.slice(fence.indent)).match(/^ {0,3}(`{3,}|~{3,})\s*$/)?.[1];
        if (close && close[0] === fence.mark[0] && close.length >= fence.mark.length) fence = null;
        continue;
      }
      fence = null;
    }
    if (indented && (blank || /^ {4}/.test(line))) continue;
    indented = false;

    const prefix = line.match(CONTAINER)![0];
    const open = line.slice(prefix.length).match(/^(?:(`{3,})[^`]*|(~{3,}).*)$/);
    const contained = /[>\-*+.)]/.test(prefix);
    if (open && (contained || prefix.length <= 3 || inList)) {
      flush();
      fence = { mark: open[1] ?? open[2]!, indent: contained || inList ? prefix.length : 0, quoted: prefix.includes(">") };
      continue;
    }
    if (blank) {
      flush();
      continue;
    }
    if (/^ {4}/.test(line) && paragraph.length === 0 && !inList) {
      indented = true;
      continue;
    }
    if (LIST_ITEM.test(line)) inList = true;
    else if (!/^\s/.test(line) && paragraph.length === 0) inList = false;

    if (ATX.test(line)) {
      flush();
      headings.push(line);
      prose.push(withoutCodeSpans(line));
      continue;
    }
    if (SETEXT.test(line) && paragraph.length > 0) {
      headings.push(`${paragraph.join("\n")}\n${line}`);
      flush();
      continue;
    }
    if (LIST_ITEM.test(line) || /^ {0,3}>/.test(line)) flush();
    paragraph.push(line);
  }
  flush();
  return { headings, prose: prose.join("\n\n") };
}

function withoutCodeSpans(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; ) {
    if (text[i] === "\\" && i + 1 < text.length) {
      out += text.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (text[i] !== "`") {
      out += text[i++];
      continue;
    }
    const run = text.slice(i).match(/^`+/)![0];
    const close = [...text.slice(i + run.length).matchAll(/`+/g)].find((m) => m[0].length === run.length);
    out += close ? "\u0001" : run;
    i += run.length + (close ? close.index + run.length : 0);
  }
  return out;
}

/** 本文のうち、GitHub で働いてしまうもの。空なら、何も働かない */
export function active(markdown: string): string[] {
  const { prose } = readMarkdown(markdown);
  // 空のコメントは、文字の間を離すためだけのもの
  const text = prose.replace(/<!-- *-->/g, " ");
  // \< や \! は、ただの文字になる
  const unescaped = text.replace(/\\[\\<![]/g, "\u0002");
  const found = (source: string, re: RegExp) => [...source.matchAll(re)].map((m) => source.slice(Math.max(0, m.index - 10), m.index + 30));
  return [
    ...found(text, /(?<![A-Za-z0-9_.])@[A-Za-z0-9]/g), // 通知
    ...found(text, /(?<!&)#\d/g), // #5、owner/repo#5
    ...found(text, /\bGH-\d/gi),
    ...found(text, /\/(?:issues|pull|discussions)\/\d/gi),
    ...found(unescaped, /<[A-Za-z/!?]/g), // HTML のタグとコメント
    ...found(unescaped, /!\[/g), // 画像
  ];
}

/** 読む人に見える文字。無効にするために足したもの（空白、幅の無い文字、\、`、実体参照）を除いて比べる */
export const visible = (s: string) =>
  s
    .replace(/<!-- *-->/g, "")
    .replace(/[\u200B-\u200D\u2060\uFEFF]/g, "")
    .replace(/\\(?=[!-/:-@[-`{-~])/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/[`\s]/g, "");
