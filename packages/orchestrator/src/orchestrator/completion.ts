import { randomUUID } from "node:crypto";
import { z } from "zod";
import { IsoDateTime, t } from "@snpa/common";
import type { Config } from "./config.js";
import { logSentence, TrackerPermissionError, type Logger, type Tracker } from "./ports.js";
import { relabeledSince } from "./relabel.js";
import type { RunStateFile } from "./state.js";

/*
 * 完了したときの反映（Draft の解除とコメントの投稿）。run ごとに最後の 1 件の記録を state.json に持ち、
 * 済んだ用事から消して、用事が無くなれば記録も消す。失敗した用事は次の tick（再起動後も含む）でやり直す。
 * 権限の不足で後回しにする停止のコメントも、用事がコメントだけの記録にする。
 */

/** 残っている用事。ready は Draft を外す PR の番号、comment は投稿するコメントの本文 */
export const Completion = z.looseObject({
  id: z.string().min(1),
  /** 完了した時刻。ai:ready が、その後に付け直されたものかを見分ける。以前の版の state を読み替えた記録には無い */
  since: IsoDateTime.optional(),
  ready: z.number().int().optional(),
  comment: z.string().min(1).optional(),
});
export type Completion = z.infer<typeof Completion>;

type Task = "ready" | "comment";
type Tasks = Pick<Completion, Task>;
type Pending = Tasks & { id: string; since?: string; issueId: string };

export const newCompletion = (since: Date, tasks: Tasks): Completion => ({ id: randomUUID(), since: since.toISOString(), ...tasks });

/** state の記録から用事を消す。知らない項目がある記録は、新しい版の用事かもしれないので残す */
function removeTask(state: RunStateFile, task: Task): void {
  if (!state.completion) return;
  const rest: Completion = { ...state.completion };
  delete rest[task];
  // 以前の版の state を読み替えた記録には、値が undefined の用事があるので、キーの有無ではなく値で見る
  state.completion = Object.entries(rest).some(([k, v]) => k !== "id" && k !== "since" && v !== undefined) ? rest : undefined;
}

export class Completions {
  /** runId → 残っている用事。state.json を保存できなくても、同じ用事を繰り返さないようにメモリにも持つ */
  private readonly pending = new Map<string, Pending>();

  constructor(
    private readonly d: {
      config: Config;
      tracker: Tracker;
      log: Logger;
      updateState: (runId: string, update: (state: RunStateFile) => void) => void;
      /** 状態ラベルをまだ反映できていない */
      labelPending: (runId: string) => boolean;
      /** 権限の不足で、何も進めない */
      denied: () => boolean;
      /** tick の処理件数に数える */
      acted: () => void;
      /** ai:ready の付け直しに気づいた */
      onRelabeled: (runId: string) => void;
    },
  ) {}

  /** state の記録を、この後に行う用事として覚える。前の記録は置き換える */
  load({ runId, issueId, completion }: RunStateFile): void {
    const { id, since, ready, comment } = completion ?? {};
    if (id === undefined || (ready === undefined && comment === undefined)) this.pending.delete(runId);
    else this.pending.set(runId, { id, since, issueId, ready, comment });
  }

  hasComment(runId: string): boolean {
    return this.pending.get(runId)?.comment !== undefined;
  }

  /** Draft の解除が残っている */
  hasReady(runId: string): boolean {
    return this.pending.get(runId)?.ready !== undefined;
  }

  forget(runId: string): void {
    this.pending.delete(runId);
  }

  /**
   * Draft の解除を取りやめる。コメントは残して投稿する。
   * state を渡せばその記録から消し（保存は呼び出し側）、省略すれば、覚えていた用事があるときに state.json を書き換える。
   */
  cancelReady(runId: string, state?: RunStateFile): void {
    const had = this.pending.get(runId)?.ready !== undefined;
    this.drop(runId, "ready");
    if (state) removeTask(state, "ready");
    else if (had) this.d.updateState(runId, (s) => removeTask(s, "ready"));
  }

  /** 残っている用事を、Draft の解除、コメントの順に行う。Draft の解除ができなくても、コメントは投稿する */
  async run(runId: string): Promise<void> {
    await this.markReady(runId);
    await this.postComment(runId);
  }

  /** 前回までに済まなかった用事をやり直す */
  async flush(): Promise<void> {
    for (const runId of [...this.pending.keys()]) {
      if (this.d.denied()) return;
      if (this.hasComment(runId)) this.d.acted();
      await this.run(runId);
    }
  }

  /**
   * 完了した run の PR の Draft を外す。`ai:review` を付けられるまでは外さない。
   * 権限の不足は直らないのでやめる（人が手で外せるので、終了はしない）。
   */
  private async markReady(runId: string): Promise<void> {
    const p = this.pending.get(runId);
    if (p?.ready === undefined || this.d.denied() || this.d.labelPending(runId)) return;
    try {
      if (await this.relabeled(p)) {
        logSentence(this.d.log, "info", t(`${this.d.config.labels.ready} が付け直されたので、PR #${p.ready} の Draft の解除を取りやめました。次に完了したときに外します`, `Cancelled taking PR #${p.ready} out of draft because ${this.d.config.labels.ready} was added again. It is taken out of draft at the next completion`), { runId, pr: p.ready });
        this.cancelReady(runId);
        this.d.onRelabeled(runId);
        return;
      }
    } catch (e) {
      this.d.log("error", "failed to get issue; will try again", { runId, error: (e as Error).message });
      return;
    }
    try {
      await this.d.tracker.markReadyForReview(p.ready);
    } catch (e) {
      const error = (e as Error).message;
      if (!(e instanceof TrackerPermissionError)) {
        this.d.log("error", "failed to mark pull request ready for review; will try again", { runId, pr: p.ready, error });
        return;
      }
      const { owner, name } = this.d.config.repo;
      logSentence(this.d.log,
        "error",
        t(`権限がないため、PR ${owner}/${name}#${p.ready} の Draft を外せません。手で「Ready for review」を押してください。自動で外すには、トークンの Pull requests と Contents の両方に Read and write の権限が必要です。`, `No permission to take PR ${owner}/${name}#${p.ready} out of draft. Press "Ready for review" by hand. To do this automatically, the token needs Read and write permission for both Pull requests and Contents.`),
        { runId, error },
      );
    }
    this.d.acted();
    this.done(runId, p.id, "ready");
  }

  /** 完了した後に、人が ai:ready を付け直したか */
  private relabeled({ issueId, since }: Pending): Promise<boolean> {
    return relabeledSince(this.d.tracker, this.d.config.labels.ready, issueId, since);
  }

  /** 投稿してから state に記録するまでに落ちると 2 回投稿するが、伝わらないよりよい。 */
  private async postComment(runId: string): Promise<void> {
    const p = this.pending.get(runId);
    if (p?.comment === undefined || this.d.denied()) return; // 権限が無ければ、起動し直した後に投稿する
    try {
      await this.d.tracker.addComment(p.issueId, p.comment);
    } catch (e) {
      this.d.log("error", "failed to comment; will try again", { runId, error: (e as Error).message });
      return;
    }
    this.done(runId, p.id, "comment");
  }

  /** 済んだ用事を消す。実行している間に記録が置き換わっていれば、新しい記録の用事は消さない */
  private done(runId: string, id: string, task: Task): void {
    if (this.pending.get(runId)?.id === id) this.drop(runId, task);
    this.d.updateState(runId, (s) => {
      if (s.completion?.id === id) removeTask(s, task);
    });
  }

  private drop(runId: string, task: Task): void {
    const p = this.pending.get(runId);
    if (!p) return;
    delete p[task];
    if (p.ready === undefined && p.comment === undefined) this.pending.delete(runId);
  }
}
