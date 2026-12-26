import type { Blocker } from "@agent-sandbox/common";

/** 仕様ドキュメントに追記する「確定事項」節 */
export function renderSpecAddendum(input: {
  issueNumber: number;
  approvedBy: string;
  items: { blocker: Blocker; answer: string }[];
}): string {
  const head = `\n\n## 確定事項（Issue #${input.issueNumber} / 承認: ${input.approvedBy}）\n`;
  const body = input.items
    .map(({ blocker, answer }) => `\n### ${blocker.id}: ${blocker.question.split("\n")[0]}\n\n${answer}\n`)
    .join("");
  return head + body;
}
