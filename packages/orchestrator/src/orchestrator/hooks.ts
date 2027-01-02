/*
 * 完了の hook（docs/orchestrator.md「完了の hook」）。run ごとに最後の完了の 1 件を state.json の reviewHook に持ち、
 * 成功するか、取りやめるか、やり直しを使い切ったら消す。コマンドは tick で起動するだけで、終わるのは待たない。
 */
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { IsoDateTime, t } from "@snpa/common";
import type { Config } from "./config.js";
import { logSentence, type Logger, type Tracker } from "./ports.js";
import { runGroup } from "./process-group.js";
import { relabeledSince } from "./relabel.js";
import type { RunStateFile } from "./state.js";

export const ReviewHook = z.looseObject({
  /** 受け手が重複を見分ける ID（deliveryId）。完了ごとに変わり、やり直しでは変わらない */
  id: z.string().min(1),
  /** 完了した時刻。ai:ready が、その後に付け直されたものかを見分ける */
  since: IsoDateTime,
  pr: z.looseObject({ number: z.number().int(), url: z.string() }).nullable(),
  /** 失敗した回数 */
  failures: z.number().int().min(0).default(0),
  retryAt: IsoDateTime.optional(),
});
export type ReviewHook = z.infer<typeof ReviewHook>;

export const newReviewHook = (since: Date, pr: { number: number; url: string } | null): ReviewHook => ({
  id: randomUUID(),
  since: since.toISOString(),
  pr: pr && { number: pr.number, url: pr.url },
  failures: 0,
});

type Pending = ReviewHook & { issueId: string; issueNumber: number; branch: string };

/** コマンドの終わり方。stopped は、終了のために止めた */
type Outcome = { kind: "exit"; code: number | null } | { kind: "timeout" } | { kind: "unstartable" } | { kind: "stopped" };

class HookTimeout extends Error {}

export class ReviewHooks {
  /** runId → まだ成功していない、最後の完了の分 */
  private readonly pending = new Map<string, Pending>();
  /** deliveryId → 実行中か、終わって結果をまだ扱っていないコマンド。取りやめた分も、終わるまで持つ */
  private readonly running = new Map<string, Promise<void>>();
  private readonly finished: { runId: string; id: string; outcome: Outcome; at: Date }[] = [];
  private readonly abort = new AbortController();

  constructor(
    private readonly d: {
      config: Config;
      tracker: Tracker;
      /** コマンドに渡す環境変数。認証情報を除いてある */
      env: NodeJS.ProcessEnv;
      log: Logger;
      now: () => Date;
      updateState: (runId: string, update: (state: RunStateFile) => void) => void;
      /** ai:review の反映か、Draft の解除が済んでいない */
      waiting: (runId: string) => boolean;
      /** 終了中か、権限の不足で、何も起動しない */
      halted: () => boolean;
      /** tick の処理件数に数える */
      acted: () => void;
    },
  ) {}

  /** state の記録を覚える。前の記録は置き換える */
  load({ runId, issueId, issueNumber, branch, reviewHook }: RunStateFile): void {
    if (reviewHook) this.pending.set(runId, { ...reviewHook, issueId, issueNumber, branch });
    else this.pending.delete(runId);
  }

  /**
   * まだ成功していない呼び出しがあり、run のファイルを消せない。Draft の解除を待つ分は含めない。
   * 解除のやり直しは保持期間であきらめるので、待つと、いつまでも消えないことがある。
   */
  blocksRemoval(runId: string): boolean {
    return this.pending.has(runId) && !this.d.waiting(runId);
  }

  /** run のファイルを消したので、残っていた呼び出しをあきらめる */
  forget(runId: string): void {
    const p = this.pending.get(runId);
    if (!p) return;
    this.pending.delete(runId);
    logSentence(this.d.log, "warn", t("Draft を外せないまま保持期間を過ぎて run を消したので、review hook を呼ぶのをやめました", "Stopped calling the review hook because the run was deleted after the retention period without being taken out of draft"), { runId, deliveryId: p.id });
  }

  /**
   * 前の完了の分を取りやめる。実行中のコマンドは止めないが、失敗してもやり直さない。
   * state を渡せばその記録から消し（保存は呼び出し側）、省略すれば state.json を書き換える。
   */
  cancel(runId: string, state?: RunStateFile, reason = t("次の処理に移るので", "because the run is moving on to the next step")): void {
    const p = this.pending.get(runId);
    if (p) {
      this.pending.delete(runId);
      const note = this.running.has(p.id) ? t("実行中のコマンドは止めませんが、失敗してもやり直しません", "The running command is not stopped, but it is not retried if it fails") : t("以後は呼びません", "It is not called anymore");
      logSentence(this.d.log, "info", t(`${reason}、前の完了の review hook を取りやめました。${note}`, `Cancelled the review hook of the previous completion ${reason}. ${note}`), { runId, deliveryId: p.id });
    }
    if (state) state.reviewHook = undefined;
    else if (p) this.d.updateState(runId, (s) => this.removeRecord(s, p.id));
  }

  /** 終わったコマンドの結果を扱い、呼ぶ時が来たものを起動する */
  async flush(): Promise<void> {
    this.settle();
    for (const [runId, p] of [...this.pending]) {
      if (this.d.halted()) return;
      if (!this.d.config.hooks?.review) {
        this.cancel(runId, undefined, t("設定に hooks.review が無いので", "because the config has no hooks.review"));
        continue;
      }
      if (this.running.has(p.id) || this.d.waiting(runId)) continue;
      if (p.retryAt !== undefined && Date.parse(p.retryAt) > this.d.now().getTime()) continue;
      const { ready } = this.d.config.labels;
      try {
        if (await relabeledSince(this.d.tracker, ready, p.issueId, p.since)) {
          this.cancel(runId, undefined, t(`${ready} が付け直されたので`, `because ${ready} was added again`));
          continue;
        }
      } catch (e) {
        this.d.log("error", "failed to get issue; will try again", { runId, error: (e as Error).message });
        continue;
      }
      // 確かめる間に、終了が始まったり、記録が変わったりしていないか
      if (this.d.halted() || this.pending.get(runId) !== p) continue;
      this.start(runId, p);
    }
  }

  /** 実行中のコマンドを、起動した子プロセスごと止める。止めた分は記録に残るので、次の起動でやり直す */
  async shutdown(): Promise<void> {
    this.abort.abort(new Error(t("終了するので、hook を止めました", "Exiting, so the hook was stopped")));
    await Promise.all(this.running.values());
    this.settle();
  }

  private start(runId: string, p: Pending): void {
    const { command, timeoutMs } = this.d.config.hooks!.review!;
    const { owner, name, apiBase, baseBranch } = this.d.config.repo;
    const input = {
      schemaVersion: 1,
      event: "review",
      deliveryId: p.id,
      runId,
      repo: { owner, name, apiBase },
      issue: { number: p.issueNumber },
      branch: p.branch,
      baseBranch,
      pr: p.pr && { number: p.pr.number, url: p.pr.url },
    };
    const [file, ...args] = command;
    this.d.acted();
    logSentence(this.d.log, "info", t("review hook を呼びます", "Calling the review hook"), { runId, deliveryId: p.id });
    // 出力には認証情報が混ざることがあるので、読まずに捨てる。起動の失敗の文も、ログに載せない
    const done = runGroup(file!, args, {
      env: this.d.env,
      input: JSON.stringify(input),
      discardOutput: true,
      timeoutMs,
      timeoutError: () => new HookTimeout(),
      signal: this.abort.signal,
    })
      .then(
        ({ code }): Outcome => ({ kind: "exit", code }),
        (e): Outcome => (e instanceof HookTimeout ? { kind: "timeout" } : { kind: this.abort.signal.aborted ? "stopped" : "unstartable" }),
      )
      .then((outcome) => {
        this.finished.push({ runId, id: p.id, outcome, at: this.d.now() });
      });
    this.running.set(p.id, done);
  }

  /** 終わったコマンドの結果を記録する。tick の途中の処理が持っている古い state に上書きされないよう、終わった時点では書かない */
  private settle(): void {
    for (const { runId, id, outcome, at } of this.finished.splice(0)) {
      this.running.delete(id);
      if (outcome.kind === "stopped") continue;
      this.d.acted();
      const meta = { runId, deliveryId: id, ...(outcome.kind === "exit" ? { exitCode: outcome.code } : {}) };
      const succeeded = outcome.kind === "exit" && outcome.code === 0;
      // 端末の表示は文だけを出すので、終了コードは文にも入れる
      const how = {
        exit: t(`失敗しました（終了コード ${outcome.kind === "exit" ? (outcome.code ?? "なし") : ""}）`, `failed (exit code ${outcome.kind === "exit" ? (outcome.code ?? "none") : ""})`),
        timeout: t("時間切れになりました", "timed out"),
        unstartable: t("起動できませんでした", "could not be started"),
      }[outcome.kind];
      const p = this.pending.get(runId);
      // 取りやめた分か、次の完了の分に置き換わった。結果は記録しない
      if (p?.id !== id) {
        logSentence(this.d.log, "info", t(`取りやめた review hook のコマンドが${succeeded ? "成功しました" : how}`, `The cancelled review hook command ${succeeded ? "succeeded" : how}`), meta);
        continue;
      }
      if (succeeded) {
        logSentence(this.d.log, "info", t("review hook が成功しました", "The review hook succeeded"), meta);
        this.remove(runId, id);
        continue;
      }
      const failures = p.failures + 1;
      const { maxRetries, retryBackoffMs } = this.d.config;
      if (failures > maxRetries) {
        logSentence(this.d.log, "error", t(`review hook が${how}。やり直しの上限に達したので、以後は呼びません`, `The review hook ${how}. The retry limit was reached, so it is not called anymore`), meta);
        this.remove(runId, id);
        continue;
      }
      const retryAt = new Date(at.getTime() + retryBackoffMs * 2 ** (failures - 1)).toISOString();
      logSentence(this.d.log, "warn", t(`review hook が${how}。やり直します`, `The review hook ${how}. Will retry`), meta);
      this.pending.set(runId, { ...p, failures, retryAt });
      this.d.updateState(runId, (s) => {
        if (s.reviewHook?.id === id) Object.assign(s.reviewHook, { failures, retryAt });
      });
    }
  }

  private remove(runId: string, id: string): void {
    this.pending.delete(runId);
    this.d.updateState(runId, (s) => this.removeRecord(s, id));
  }

  private removeRecord(state: RunStateFile, id: string): void {
    if (state.reviewHook?.id === id) state.reviewHook = undefined;
  }
}
