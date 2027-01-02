import { t } from "./lang.js";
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

export const normalizeNewlines = (body: string): string => body.replace(/\r\n?/g, "\n");

/** 本文を指示書の文にする。改行をそろえ、見えない文字と前後の空行を除く。何も残らなければ空文字 */
export function issueSpecText(body: string): string {
  const text = plainText(normalizeNewlines(body));
  return text.trim() ? `${text.replace(/^(?:[ \t]*\n)+/, "").trimEnd()}\n` : "";
}

/**
 * HTML のタグ、コメント、処理命令など。閉じていなくても数える。<https://...> の自動リンクは、画面にそのまま見える。
 * バッククォートを含めば数える。コードの境目をまたぐと、本文では数えず、表示結果では数えることになり、隠した文の数を埋め合わせられる。
 */
const HTML = /<(?!https?:\/\/[^\s<>`]*>)[a-z\/!?]/i;
/** 行頭（引用とリストの記号の後も含む）の `[名前]:`。参照定義か脚注。名前は、複数行でも空でも数える */
const DEFINITION = /^[ \t>*+\-\d.)]*\[(?:\\[^]|[^\[\]\\])*\]:/m;

/** 本文に直接書いた pre と code の中では、隠した文の数を埋め合わせられる */
const CODE_TAG = /<(?:pre|code)/i;
/** `<` の文字参照。`;` の省略と、先頭の 0 も含む */
const LT_REFERENCE = /&(?:lt|#0*60(?!\d)|#x0*3c(?![\da-f]))/i;

export interface Unseen {
  /** 当たった行（本文の何行目か）。コードの中の行も含む */
  lines: number[];
  html: boolean;
  definition: boolean;
  /** 通さない理由。no-html は、表示結果が無く確かめられない */
  why: "code-tag" | "reference" | "no-html" | "unbalanced" | "hidden";
}

/** 見えない文字で分けて、見つからなくすることもできるので、先に除く。ESC だけを先に消すのは、制御列として除くと後ろの [ まで消えるため */
const visible = (text: string): string => plainText(normalizeNewlines(text).replaceAll("\x1b", ""));

const matches = (text: string, pattern: RegExp) => [...text.matchAll(new RegExp(pattern, `${pattern.flags}g`))];

const ENTITIES: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'", nbsp: "\u00a0" };
/** 文字参照を 1 回だけ戻す */
const decodeEntities = (text: string): string =>
  text.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (all, name: string) => {
    if (name[0] !== "#") return ENTITIES[name] ?? all;
    const code = Number(name[1] === "x" || name[1] === "X" ? `0x${name.slice(2)}` : name.slice(1));
    return code <= 0x10ffff ? String.fromCodePoint(code) : all;
  });

/** タグか、コメントなどの始まり。属性の値の中の `<` と `>` は、タグとみなさない */
const TAG = /<!|<(\/?)([a-z][a-z\d-]*)(?![a-z\d-])(?:[^<>"']|"[^"]*"|'[^']*')*>/gi;

/**
 * 表示結果の、pre と code の要素の中の文を取り出す。入れ子は、外側の 1 つにまとめる。
 * all は pre と code、pre は pre だけ。対応が取れなければ null。
 */
function codeTexts(html: string): { all: string[]; pre: string[] } | null {
  const all: string[] = [];
  const pre: string[] = [];
  const open: string[] = [];
  let inAll = "";
  let inPre = "";
  let pres = 0;
  let from = 0;
  for (const tag of html.matchAll(TAG)) {
    const text = html.slice(from, tag.index);
    if (open.length) inAll += text;
    if (pres) inPre += text;
    from = tag.index + tag[0].length;
    if (tag[0] === "<!") return null; // 表示結果にコメントは残らないはず。中のタグを数えないよう、止める
    const name = tag[2]!.toLowerCase();
    if (name !== "pre" && name !== "code") continue;
    if (!tag[1]) {
      open.push(name);
      if (name === "pre") pres++;
      continue;
    }
    if (open.pop() !== name) return null;
    if (name === "pre" && --pres === 0) {
      pre.push(inPre);
      inPre = "";
    }
    if (open.length === 0) {
      all.push(inAll);
      inAll = "";
    }
  }
  return open.length ? null : { all, pre };
}

/**
 * 画面に見えない文を隠せる書き方を探す。GitHub が作った表示結果（body_html）で、
 * すべてがコードとして表示されていると確かめられれば null。
 * どこまでがコードかは、自分では判断しない。GitHub とずれると、隠した文を見逃すため。
 */
export function findUnseen(body: string, html: string | undefined): Unseen | null {
  const text = visible(body);
  const found = { html: matches(text, HTML), definition: matches(text, DEFINITION) };
  if (!found.html.length && !found.definition.length) return null;

  const lines: number[] = [];
  let line = 1;
  let counted = 0;
  for (const index of [...found.html, ...found.definition].map((m) => m.index).sort((a, b) => a - b)) {
    for (; counted < index; counted++) if (text[counted] === "\n") line++;
    if (lines.at(-1) !== line) lines.push(line);
  }
  const unseen = (why: Unseen["why"]): Unseen => ({ lines, html: found.html.length > 0, definition: found.definition.length > 0, why });

  // 除く前の本文も見る。見えない文字を除くと、文字参照の後ろの数字がつながって、見つからなくなることがある
  if (CODE_TAG.test(text) || CODE_TAG.test(body)) return unseen("code-tag");
  if (found.html.length && (LT_REFERENCE.test(text) || LT_REFERENCE.test(body))) return unseen("reference");
  if (html === undefined) return unseen("no-html");
  const code = codeTexts(html);
  if (!code) return unseen("unbalanced");
  const count = (texts: string[], pattern: RegExp) => texts.reduce((n, t) => n + matches(visible(decodeEntities(t)), pattern).length, 0);
  // 参照定義は pre の中だけ。文の途中のインラインコードは、取り出すと行頭に見える
  const same = count(code.all, HTML) === found.html.length && count(code.pre, DEFINITION) === found.definition.length;
  return same ? null : unseen("hidden");
}

const WHY: Record<Unseen["why"], string> = {
  "code-tag": t(
    "本文に `<pre` か `<code` の文字列があるため、表示結果では確かめられません（コードの中にあっても同じです）。`pre` や `code` のタグは直接書かず、Markdown のコード記法を使ってください。",
    "The body contains the text `<pre` or `<code`, so the rendered result cannot be used to check it (even if it is inside code). Do not write `pre` or `code` tags directly; use Markdown code syntax.",
  ),
  reference: t("HTML の書き方と `<` の文字参照（`&lt;` など）の両方があるため、表示結果では確かめられません。", "The body has both HTML syntax and a character reference for `<` (such as `&lt;`), so the rendered result cannot be used to check it."),
  "no-html": t("本文の表示結果を取得できないため、コードとして表示されているかを確かめられません。", "The rendered body could not be fetched, so it cannot be confirmed that these are shown as code."),
  unbalanced: t("本文の表示結果を読めないため、コードとして表示されているかを確かめられません。", "The rendered body could not be parsed, so it cannot be confirmed that these are shown as code."),
  hidden: t("コードとして表示されていないものがあります。", "Some of them are not shown as code."),
};

/** 本文を使わない理由。隠した文を広めないよう、本文の文は載せない */
export const unseenReason = ({ lines, html, definition, why }: Unseen): string => {
  const kinds = [
    html && t("HTML のタグかコメント", "an HTML tag or comment"),
    definition && t("参照定義か脚注（行頭の [名前]: の形）", "a reference definition or footnote ([name]: at the start of a line)"),
  ].filter(Boolean).join(t("と、", " and "));
  const numbers = lines.join(t("、", ", "));
  return (
    t(
      `本文の ${numbers} 行目に、${kinds}があります。画面に見えない指示が混ざりうるので、そのままでは使いません。` +
        "引数などの表記は、コード（バッククォートかコードブロック）に入れてください。行の番号には、コードに入っている行も並びます。",
      `The body has ${kinds} on line ${numbers}. Instructions that are invisible on screen could be hidden there, so the body is not used as is. ` +
        "Put notation such as arguments in code (backticks or a code block). The line numbers also include lines that are inside code. ",
    ) + WHY[why]
  );
};
