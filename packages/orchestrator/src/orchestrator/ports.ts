import type { Blocker } from "@snpa/common";

export interface Issue {
  id: string; // トラッカー内の一意ID（GitHub では issue 番号の文字列）
  number: number;
  title: string;
  body: string;
  /** GitHub が作った本文の表示結果。getIssue だけが読む。取れなければ undefined */
  bodyHtml?: string;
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

/** 本文と、それを人が確かめた後に編集されていないかを見るための時刻。どちらもトラッカーの時計なので、互いに比べられる */
export interface IssueBody {
  body: string;
  /** 本文を最後に編集した時刻。編集されていなければ null */
  editedAt: string | null;
  /** ラベルが最後に付いた時刻。付いた記録が無ければ null */
  labeledAt: string | null;
}

/** トークンの権限が足りず、操作を断られた（rate limit は含まない）。時間をおいても直らない */
export class TrackerPermissionError extends Error {}

/** 課題トラッカー（GitHub Issues など）。差し替え可能にするための最小インターフェース。 */
export interface Tracker {
  listByLabel(label: string): Promise<Issue[]>;
  getIssue(id: string): Promise<Issue>;
  addComment(id: string, body: string): Promise<Comment>;
  /** ラベルが最後に付いた時刻（ISO 8601。このマシンの時計に合わせたもの）。付いた記録が無ければ null。 */
  labeledAt(id: string, label: string): Promise<string | null>;
  /** 今の本文と、最後の編集、ラベルが最後に付いた時刻を、同じ時点の内容として読む。 */
  readBody(id: string, label: string): Promise<IssueBody>;
  setLabels(id: string, change: { add?: string[]; remove?: string[] }): Promise<void>;
  /** 開いている Draft の PR の Draft を外す。Draft でない、閉じた、マージ済みの PR には何もしない。状態を読めなければ例外。 */
  markReadyForReview(prNumber: number): Promise<void>;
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
  /** signal が中断されたら、作るのをやめる */
  propose(input: { issue: Issue; blockers: Blocker[]; specText: string | null }, signal?: AbortSignal): Promise<BlockerProposal[]>;
}

export type LogLevel = "debug" | "info" | "warn" | "error";
export type Logger = (level: LogLevel, message: string, meta?: Record<string, unknown>) => void;

/**
 * 利用者向けの文（t() で書く）のログ。端末の表示は、この文をそのまま出す（log-view.ts）ので、英語の側は大文字で始める。
 * log() を直接呼ぶ message は、log-view.ts に対応する文を持つ英語のログにする
 */
export const logSentence = (log: Logger, level: LogLevel, message: string, meta?: Record<string, unknown>): void => log(level, message, meta);
