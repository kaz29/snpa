import { plainText, type Blocker } from "@snpa/common";

const addendumHead = (issueNumber: number) => `\n\n## 確定事項（Issue #${issueNumber} / 承認: `;

/** 仕様ドキュメントに追記する「確定事項」節 */
export function renderSpecAddendum(input: {
  issueNumber: number;
  approvedBy: string;
  items: { blocker: Blocker; answer: string }[];
}): string {
  const head = `${addendumHead(input.issueNumber)}${input.approvedBy}）\n`;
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
    return !rest || rest.startsWith(addendumHead(o.issueNumber)) ? rest : null;
  };
  if (answers(next) !== null) return file; // コミットした後、記録する前に落ちた
  const kept = answers(previous);
  return kept === null ? null : next + kept;
}
