/**
 * `snpa reply <runsRoot>` の一覧の組み立て。仕様: docs/human-loop.md「一覧の表示」
 *
 * 表示する文はすべて plainText を通してから、決まった色だけを付ける。
 * 0〜4 桁目から始まる行は CLI の見出し、項目名、コマンドだけにして、AI の文はそれより深く置く。
 */
import { plainText, shellQuote, type ReplyAction, type Stop, type StopDraft, t } from "@snpa/common";

const BOLD = [1, 22] as const;
const RED = [31, 39] as const;
const GREEN = [32, 39] as const;
const YELLOW = [33, 39] as const;
const GRAY = [90, 39] as const;
type Color = typeof BOLD | typeof RED | typeof GREEN | typeof YELLOW | typeof GRAY;

/** AI の文の本文と、項目名の後の文の 2 行目以降を置く桁 */
const BODY = 6;
const RULE_WIDTH = 48;

export interface ViewOptions {
  color: boolean;
  /** 端末の幅。端末でなければ undefined（折り返さない） */
  columns: number | undefined;
}

/** 1 件の停止。stop が読めなければ error */
export interface StopView {
  /** 回答を書く先。利用者が渡したままの値か、--all ならプロジェクトの設定の値 */
  runsRoot: string;
  /** --all のプロジェクトの名前。見出しにだけ付ける */
  project?: string;
  runId: string;
  stopId: string;
  stop: { ok: true; value: Stop } | { ok: false; error: string };
  draft: StopDraft | null;
  /** 最後の回答の状態 */
  latest: { replyId: string; state: string; rejected: boolean } | null;
}

/* ------------------------------- 幅と折り返し ------------------------------- */

const ZERO_WIDTH = /[\p{Mn}\p{Me}\u200c\u200d]/u;
const WIDE =
  /[\p{Emoji_Presentation}\u1100-\u115f\u2329\u232a\u2e80-\u303e\u3041-\ua4cf\ua960-\ua97f\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6\u{16fe0}-\u{1b2ff}\u{1f000}-\u{1faff}\u{20000}-\u{3fffd}]/u;

/** 端末での桁数。迷うものは多めに数える（少なく数えると、端末が勝手に折り返して字下げが崩れる） */
function width(text: string): number {
  let w = 0;
  for (const char of text) {
    if (char === "\ufe0f") w += 1; // 直前の文字が絵文字の形（2 桁）になる
    else if (!ZERO_WIDTH.test(char)) w += WIDE.test(char) ? 2 : 1;
  }
  return w;
}

const segmenter = new Intl.Segmenter();

/** 1 行を、1 行目は first 桁、続きは rest 桁に収まるように分ける。半角の語は、できれば空白で切る */
function wrap(line: string, first: number, rest: number): string[] {
  const chunks: string[] = [];
  let chunk = "";
  let used = 0;
  const room = () => Math.max(chunks.length ? rest : first, 2);
  const push = (piece: string) => {
    const w = width(piece);
    if (chunk && used + w > room()) {
      const space = chunk.lastIndexOf(" ");
      const inWord = /^[!-~]/.test(piece) && /[!-~]$/.test(chunk);
      const head = inWord && space > 0 ? chunk.slice(0, space).trimEnd() : "";
      const carried = head ? chunk.slice(space + 1) : "";
      chunks.push(head || chunk.trimEnd());
      chunk = carried;
      used = width(carried);
      if (piece === " " && !chunk) return;
      if (chunk && used + w > room()) {
        chunks.push(chunk);
        chunk = "";
        used = 0;
      }
    }
    chunk += piece;
    used += w;
  };
  for (const { segment } of segmenter.segment(line)) {
    // 1 行に入らない長いまとまりは、文字ごとに分ける
    if (width(segment) > Math.max(Math.min(first, rest), 2)) for (const char of segment) push(char);
    else push(segment);
  }
  chunks.push(chunk);
  return chunks;
}

/* --------------------------------- 組み立て --------------------------------- */

interface BlockOptions {
  /** 1 行目の桁 */
  indent: number;
  /** 改行した行と、折り返した行の桁 */
  hang?: number;
  /** 1 行目の先頭に付ける項目名 */
  label?: string;
  color?: Color;
}

function createPage({ color, columns }: ViewOptions) {
  const lines: string[] = [];
  const paint = (text: string, c: Color | undefined) => (color && c && text ? `\x1b[${c[0]}m${text}\x1b[${c[1]}m` : text);
  return {
    lines,
    blank: () => void lines.push(""),
    /** 項目名と文を足す。文が空でも項目名があれば出す */
    add(text: string, { indent, hang = BODY, label = "", color: c }: BlockOptions): void {
      const body = plainText(text).trim();
      if (!body && !label) return;
      body.split("\n").forEach((source, i) => {
        const at = i === 0 ? indent : hang;
        const full = (i === 0 ? plainText(label) : "") + source;
        const parts = columns ? wrap(full.replaceAll("\t", "    "), columns - at, columns - hang) : [full];
        parts.forEach((part, j) => {
          const shown = part.trimEnd();
          lines.push(shown ? `${" ".repeat(j === 0 ? at : hang)}${paint(shown, c)}` : "");
        });
      });
    },
    /** 貼って使えるように、折り返さない */
    command: (text: string) => void lines.push(`    ${plainText(text)}`),
  };
}
type Page = ReturnType<typeof createPage>;

const filled = (text: string | undefined): boolean => Boolean(text && plainText(text).trim());

function addBlocker(page: Page, b: Stop["blockers"][number], proposal: StopDraft["proposals"][number] | undefined): void {
  page.add(b.question, { indent: BODY, color: BOLD });
  if (b.options.length) {
    page.blank();
    page.add(t("選択肢", "Options"), { indent: 2 });
    b.options.forEach((o, i) => {
      const number = `${i + 1}. `;
      const column = 4 + number.length;
      page.add(o.label, { indent: 4, hang: column, label: number });
      page.add(o.description, { indent: column, hang: column });
    });
  }
  if (proposal && (filled(proposal.answer) || filled(proposal.rationale))) {
    page.blank();
    page.add(t("💡 AI の回答案（推測を含みます）", "💡 AI draft answer (includes guesses)"), { indent: 2, color: GREEN });
    page.add(proposal.answer, { indent: BODY });
    if (filled(proposal.rationale)) page.add(proposal.rationale, { indent: 4, label: t("理由: ", "Rationale: "), color: GRAY });
  }
  if (filled(b.impact) || filled(b.evidence)) page.blank();
  if (filled(b.impact)) page.add(b.impact, { indent: 2, label: t("影響: ", "Impact: "), color: GRAY });
  if (filled(b.evidence)) page.add(b.evidence, { indent: 2, label: t("根拠: ", "Evidence: "), color: GRAY });
}

/** 「答えるには」。そのまま実行できるものだけを出す */
function addCommands(page: Page, { runsRoot, runId, stop: read, draft }: StopView): void {
  if (!read.ok) return;
  const stop = read.value;
  const can = (action: ReplyAction) => stop.allowedActions.includes(action);
  if (!can("resume") && !can("abort")) return;

  // `-` で始まる場所は、オプションと読まれないようにする
  const root = shellQuote(runsRoot.startsWith("-") ? `./${runsRoot}` : runsRoot);
  const guide = (title: string, args: string) => {
    page.add(title, { indent: 2 });
    page.command(`snpa reply ${root} ${runId} ${args}`);
  };
  // 単一引用符: 回答の ` や $ をシェルに展開させない。`=` でつなぐ: `-` で始まる ID をオプションと読ませない
  const answers = (ids: string[]) => ids.map((id) => t(` --answer='${id}=<回答>'`, ` --answer='${id}=<answer>'`)).join("");

  page.blank();
  page.add(t("答えるには", "To reply"), { indent: 0 });
  if (can("resume")) {
    const ids = [...new Set(stop.blockers.map((b) => b.id))];
    // 停止に無い ID の回答案があると、--use-draft は却下される
    const proposals = new Map((draft?.proposals.every((p) => ids.includes(p.blockerId)) ? draft.proposals : []).map((p) => [p.blockerId, p.answer]));
    const missing = ids.filter((id) => !filled(proposals.get(id)));
    if (!ids.length) {
      guide(t("再開する", "Resume"), "resume");
    } else if (!missing.length) {
      guide(t("回答案のまま再開する", "Resume with the draft answers"), "resume --use-draft");
      guide(t("一部だけ自分で答える", "Answer some yourself"), `resume --use-draft${answers(ids.slice(0, 1))}`);
    } else if (missing.length < ids.length) {
      guide(t("回答案の無い質問に答えて再開する", "Answer the questions without a draft and resume"), `resume --use-draft${answers(missing)}`);
    } else {
      guide(t("自分で答えて再開する", "Answer yourself and resume"), `resume${answers(ids)}`);
    }
  }
  if (can("abort")) guide(t("中止する", "Abort"), "abort");
}

/** 一覧の全体 */
export function formatStops(views: StopView[], options: ViewOptions): string {
  const page = createPage(options);
  for (const view of views) {
    const { project, runId, stopId, stop: read, draft, latest } = view;
    const count = read.ok ? t(`（質問 ${read.value.blockers.length} 件）`, ` (questions: ${read.value.blockers.length})`) : "";
    page.add(t(`🙋 ${project === undefined ? "" : `${project}/`}${runId}  停止 ${stopId}${count}`, `🙋 ${project === undefined ? "" : `${project}/`}${runId}  stop ${stopId}${count}`), { indent: 0, color: BOLD });
    if (!read.ok) {
      page.add(read.error, { indent: 2, label: t("停止の記録を読めません: ", "Cannot read the stop record: "), color: RED });
      page.blank();
      continue;
    }
    const stop = read.value;
    page.add(t(`種類: ${stop.kind}`, `Kind: ${stop.kind}`), { indent: 3 });
    page.add(stop.message, { indent: BODY });

    const proposals = new Map((draft?.proposals ?? []).map((p) => [p.blockerId, p]));
    stop.blockers.forEach((b, i) => {
      const title = t(`━━ 質問 ${i + 1}/${stop.blockers.length}  ${b.id} `, `━━ Question ${i + 1}/${stop.blockers.length}  ${b.id} `);
      const fill = Math.min(options.columns ?? RULE_WIDTH, RULE_WIDTH) - width(title);
      page.blank();
      page.add(`${title}${"━".repeat(Math.max(fill, 2))}`, { indent: 0, color: YELLOW });
      page.blank();
      addBlocker(page, b, proposals.get(b.id));
    });

    if (latest) {
      page.blank();
      page.add(latest.state, { indent: 2, label: t(`回答 ${latest.replyId}: `, `Reply ${latest.replyId}: `), color: latest.rejected ? RED : undefined });
    }
    addCommands(page, view);
    page.blank();
  }
  return page.lines.join("\n");
}
