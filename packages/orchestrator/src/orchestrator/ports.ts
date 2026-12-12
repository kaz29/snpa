import type { Blocker } from "@agent-sandbox/common";

export interface Issue {
  id: string; // トラッカー内の一意ID（GitHub では issue 番号の文字列）
  number: number;
  title: string;
  body: string;
  url: string;
  labels: string[];
  state: "open" | "closed";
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
  /** 人が編集した最新の本文を読むために使う */
  getComment(id: string, commentId: string): Promise<Comment>;
  setLabels(id: string, change: { add?: string[]; remove?: string[] }): Promise<void>;
  /** ラベルを最後に付けたユーザー（承認者の確認用）。不明なら null。 */
  getLabelActor(id: string, label: string): Promise<string | null>;
}

export interface BlockerProposal {
  blockerId: string;
  /** 回答案（人が編集して承認する） */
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
