import type { Blocker } from "@snpa/common";

export interface Issue {
  id: string; // トラッカー内の一意ID（GitHub では issue 番号の文字列）
  number: number;
  title: string;
  body: string;
  url: string;
  labels: string[];
  state: "open" | "closed";
  /** 閉じた時刻（ISO 8601）。開いているか、分からなければ null。 */
  closedAt: string | null;
}

export interface Comment {
  id: string;
  body: string;
  author: string;
  url: string;
}

/** 課題トラッカー（GitHub Issues など）。差し替え可能にするための最小インターフェース。 */
export interface Tracker {
  listByLabel(label: string): Promise<Issue[]>;
  getIssue(id: string): Promise<Issue>;
  addComment(id: string, body: string): Promise<Comment>;
  /** ラベルが最後に付いた時刻（ISO 8601。このマシンの時計に合わせたもの）。付いた記録が無ければ null。 */
  labeledAt(id: string, label: string): Promise<string | null>;
  setLabels(id: string, change: { add?: string[]; remove?: string[] }): Promise<void>;
}

export interface BlockerProposal {
  blockerId: string;
  /** 回答案（人が確認・編集して回答する） */
  answer: string;
  /** AI の見立て・根拠。確定ではなく提案であることを明示する。 */
  rationale: string;
}

/** ブロッカー解消案を作る AI */
export interface Proposer {
  propose(input: { issue: Issue; blockers: Blocker[]; specText: string | null }): Promise<BlockerProposal[]>;
}

export type LogLevel = "debug" | "info" | "warn" | "error";
export type Logger = (level: LogLevel, message: string, meta?: Record<string, unknown>) => void;
