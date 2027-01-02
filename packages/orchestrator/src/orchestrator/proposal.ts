import { plainText, t, type Blocker } from "@snpa/common";

/** 「確定事項」節の見出しの書き出し。追記は、そのときの言語。引き継ぐときは、どちらの言語も認識する */
export const addendumHeads = (issueNumber: number) => ({
  // i18n-ignore: 残した指示書を、どちらの言語でも探すための値
  ja: `\n\n## 確定事項（Issue #${issueNumber} / 承認: `,
  en: `\n\n## Decisions (Issue #${issueNumber} / Approved by: `,
});

/** 仕様ドキュメントに追記する「確定事項」節 */
export function renderSpecAddendum(input: {
  issueNumber: number;
  approvedBy: string;
  items: { blocker: Blocker; answer: string }[];
}): string {
  const heads = addendumHeads(input.issueNumber);
  const head = `${t(heads.ja, heads.en)}${input.approvedBy}${t("）", ")")}\n`;
  const body = input.items
    .map(({ blocker, answer }) => `\n### ${blocker.id}: ${plainText(blocker.question).split("\n")[0]}\n\n${answer}\n`)
    .join("");
  return head + body;
}

/**
 * ブランチの指示書（file。無ければ null）を、issue の今の本文（next）に合わせた内容を返す。
 * previous は、前回コミットした本文。回答や人の修正を失わずに合わせられなければ null。
 */
export function mergeIssueSpec(o: { file: string | null; previous?: string; next: string; issueNumber: number }): string | null {
  const { file, previous, next } = o;
  if (file === null) return next;
  if (previous === next) return file;
  /** file が「本文 + 確定事項」だけなら、確定事項。ほかの変更があれば null */
  const answers = (body: string | undefined) => {
    if (body === undefined || !file.startsWith(body)) return null;
    const rest = file.slice(body.length);
    return !rest || Object.values(addendumHeads(o.issueNumber)).some((head) => rest.startsWith(head)) ? rest : null;
  };
  if (answers(next) !== null) return file; // コミットした後、記録する前に落ちた
  const kept = answers(previous);
  return kept === null ? null : next + kept;
}
