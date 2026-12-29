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

/** 本文を指示書の文にする。画面に見えないもの（HTML コメント、見えない文字）を除く。何も残らなければ空文字 */
export function issueSpecText(body: string): string {
  // 見えない文字で分けて、コメントに見えなくすることもできるので、先に除く
  const text = stripComments(plainText(body.replace(/\r\n?/g, "\n")));
  return text.trim() ? `${text.replace(/^(?:[ \t]*\n)+/, "").trimEnd()}\n` : "";
}

/**
 * コードの外の HTML コメントを除く。コードかどうかを確実に言えないとき（字下げした ``` など）は、コードとみなさずに除く。
 * 見えない指示を残すより、見える例が欠けるほうが、質問や PR で気づける。
 */
function stripComments(text: string): string {
  let out = "";
  let fence: string | null = null;
  let inHtml = false; // コメントで始まった行。続きも HTML として扱われる
  const nextClose = finder(text, /-->/g);
  const nextBlank = finder(text, /\n[ \t]*\n/g);
  for (let i = 0; i < text.length; ) {
    if (i === 0 || text[i - 1] === "\n") {
      const newline = text.indexOf("\n", i);
      const next = newline < 0 ? text.length : newline + 1;
      const line = text.slice(i, next);
      const mark = /^(?:(`{3,})[^`]*$|(~{3,}))/.exec(line);
      const opened = mark?.[1] ?? mark?.[2];
      if (fence || opened) {
        if (!fence) fence = opened!;
        else if (new RegExp(`^ {0,3}${fence[0]}{${fence.length},}\\s*$`).test(line)) fence = null;
        out += line;
        i = next;
        continue;
      }
      inHtml = /^ {0,3}<!--/.test(line);
    }
    if (text.startsWith("<!--", i)) {
      const close = nextClose(i + 2); // `<!-->` だけでも、コメントは閉じる
      // 文の途中のコメントは、段落をまたげない。またぐものは、画面にそのまま見える
      if (inHtml || close < nextBlank(i)) {
        i = Math.min(close + 3, text.length);
        continue;
      }
    }
    // エスケープした文字と、1 行の中で閉じるインラインコードは、まとめて写す
    const kept = /^(?:\\[^\n]|(`+)(?!`)[^\n]*?[^`\n]\1(?!`)|`+|[^])/u.exec(text.slice(i, i + 65_536))![0];
    out += kept;
    i += kept.length;
  }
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
