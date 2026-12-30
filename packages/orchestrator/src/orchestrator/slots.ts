/*
 * `snpa start --all` の、全プロジェクトを合わせた同時実行の枠（docs/specs/issue-206.md）。
 * 呼び出しの形だけを決めてある。本体は未実装。
 */

/** 1 プロジェクト分の、枠の窓口 */
export interface SlotQueue {
  /**
   * 枠を 1 つ予約し、返す関数を返す（2 回呼んでも、返るのは 1 つ）。待たずに答える。
   * 空きが、先に待っているプロジェクトの数以下なら null を返し、このプロジェクトを待ちの列に入れる（入っていれば順番は変えない）
   */
  reserve(): (() => void) | null;
  /** 待ちを取り下げる。予約済みの枠は返さない */
  withdraw(): void;
}

export class Slots {
  constructor(readonly max: number) {}

  queue(_project: string): SlotQueue {
    throw new Error("未実装");
  }
}
