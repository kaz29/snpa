import { basename } from "node:path";

/* Copilot 版の proposer は消した（D250）。設定に残っている人に、替え方を示す */

export const REMOVED_COPILOT =
  'snpa propose copilot は削除しました。proposer.command を ["snpa", "propose", "claude"] に替えるか、自作のコマンドを指定してください（--copilot-bin と、Copilot 向けの --model は外してください）';

/** 設定のコマンドが、消した `snpa propose copilot` か。先頭の "snpa" を、動いている snpa の入口に置き換えた後でも見分ける */
export const usesRemovedCopilot = (command: string[]): boolean =>
  command.some((arg, i) => arg === "propose" && command[i + 1] === "copilot" && /^snpa(\.mjs|\.cmd)?$/.test(basename(command[i - 1] ?? "")));
