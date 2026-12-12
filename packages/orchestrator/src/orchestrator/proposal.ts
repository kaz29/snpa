import type { Blocker } from "@agent-sandbox/common";
import type { BlockerProposal } from "./ports.js";

export const PROPOSAL_MARKER = "<!-- ai-orchestrator:proposal";

/**
 * 提案コメントの本文を作る。人は「回答案」の~~~answerブロックを編集して承認ラベルを付ける。
 * 見出しは `### blocker:<id>` 固定（parseAnswers が読む）。
 */
export function renderProposal(input: {
  runId: string;
  round: number;
  maxRounds: number;
  approvedLabel: string;
  blockers: Blocker[];
  proposals: BlockerProposal[];
}): string {
  const byId = new Map(input.proposals.map((p) => [p.blockerId, p]));
  const sections = input.blockers.map((b) => {
    const p = byId.get(b.id);
    const options = b.options.length
      ? "\n**選択肢（AIの仮定）**:\n" + b.options.map((o) => `- ${o.label}: ${o.description}`).join("\n")
      : "";
    return [
      `### blocker:${b.id}`,
      `**質問**: ${b.question}`,
      b.evidence ? `**根拠**: ${b.evidence}` : null,
      b.impact ? `**影響**: ${b.impact}` : null,
      options || null,
      p?.rationale ? `**AIの見立て（推測を含みます）**: ${p.rationale}` : null,
      "**回答案**（編集して構いません）:",
      "~~~answer",
      p?.answer ?? "",
      "~~~",
    ]
      .filter((l): l is string => l !== null) // 空の回答欄の行は残す（人が書き込む場所）
      .join("\n");
  });
  return [
    `${PROPOSAL_MARKER} run=${input.runId} round=${input.round} -->`,
    `## AI提案: ブロッカー解消（${input.round}/${input.maxRounds}回目）`,
    "実装を進めるために確認が必要な点です。AIの回答案は**推測を含む提案**です。内容を確認・編集し、問題なければ `" +
      input.approvedLabel +
      "` ラベルを付けてください。承認された内容は仕様ドキュメントに追記され、作業ブランチへコミットされます。",
    "",
    sections.join("\n\n"),
  ].join("\n");
}

/** コメント本文から blockerId → 回答 を取り出す。空の回答は含めない。 */
export function parseAnswers(body: string): Map<string, string> {
  const result = new Map<string, string>();
  const parts = body.split(/^### blocker:/m).slice(1);
  for (const part of parts) {
    const id = part.split(/\s/, 1)[0] ?? "";
    const m = /~~~answer\r?\n([\s\S]*?)\r?\n~~~/.exec(part);
    const answer = m?.[1]?.trim();
    if (id && answer) result.set(id, answer);
  }
  return result;
}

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
