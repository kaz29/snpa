/*
 * `snpa start --all` の、全プロジェクトを合わせた同時実行の枠（docs/orchestrator.md「複数のプロジェクト」）。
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
  private used = 0;
  /** 空きを待っているプロジェクト。Set は入れた順を保つ */
  private readonly waiting = new Set<string>();

  constructor(readonly max: number) {}

  queue(project: string): SlotQueue {
    return {
      reserve: () => {
        const found = [...this.waiting].indexOf(project);
        const ahead = found < 0 ? this.waiting.size : found;
        if (this.max - this.used <= ahead) {
          this.waiting.add(project);
          return null;
        }
        this.waiting.delete(project);
        this.used++;
        let held = true;
        return () => {
          if (held) this.used--;
          held = false;
        };
      },
      withdraw: () => void this.waiting.delete(project),
    };
  }
}
