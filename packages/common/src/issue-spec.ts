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

const normalizeNewlines = (body: string): string => body.replace(/\r\n?/g, "\n");

/** 本文を指示書の文にする。改行をそろえ、見えない文字と前後の空行を除く。何も残らなければ空文字 */
export function issueSpecText(body: string): string {
  const text = plainText(normalizeNewlines(body));
  return text.trim() ? `${text.replace(/^(?:[ \t]*\n)+/, "").trimEnd()}\n` : "";
}

/** HTML のタグ、コメント、処理命令など。閉じていなくても数える。<https://...> の自動リンクは、画面にそのまま見える */
const HTML = /<(?!https?:\/\/[^\s<>]*>)[a-z\/!?]/i;
/** 行頭（引用とリストの記号の後も含む）の `[名前]:`。参照定義か脚注。名前は、複数行でも空でも数える */
const DEFINITION = /^[ \t>*+\-\d.)]*\[(?:\\[^]|[^\[\]\\])*\]:/m;

export interface Unseen {
  /** 本文の何行目か */
  line: number;
  kind: "html" | "definition";
}

/**
 * 画面に見えない文を隠せる書き方を探し、最初の 1 件を返す。
 * コードの中でも数える。どこまでがコードかの判断が GitHub とずれると、隠した文を見逃すため。
 */
export function findUnseen(body: string): Unseen | null {
  // 見えない文字で分けて、見つからなくすることもできるので、先に除く。ESC だけを先に消すのは、制御列として除くと後ろの [ まで消えるため
  const text = plainText(normalizeNewlines(body).replaceAll("\x1b", ""));
  const at = (pattern: RegExp) => {
    const found = pattern.exec(text);
    return found ? found.index : Infinity;
  };
  const html = at(HTML);
  const definition = at(DEFINITION);
  const first = Math.min(html, definition);
  if (first === Infinity) return null;
  return { line: text.slice(0, first).split("\n").length, kind: html < definition ? "html" : "definition" };
}

/** 本文を使わない理由。隠した文を広めないよう、本文の文は載せない */
export const unseenReason = ({ line, kind }: Unseen): string =>
  `本文の ${line} 行目に、${kind === "html" ? "HTML のタグかコメント" : "参照定義か脚注（行頭の [名前]: の形）"}があります。` +
  "画面に見えない指示が混ざりうるので、そのままでは使いません（コードの中にあっても同じです）。";
