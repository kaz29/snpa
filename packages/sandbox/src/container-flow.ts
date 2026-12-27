import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { AUTH_ENV, selectAuth } from "./auth.js";
import { askClaude } from "./claude.js";
import { forgetSetup, Sandbox } from "./container.js";
import { RunFailure, type Flow, type Outcome } from "./flow.js";
import type { PrepareImage } from "./image.js";
import { ImplLoop } from "./impl-loop.js";
import { checkResolutions, phaseInput, readSpec, renameAnswered, SpecAnalysis, specAnalysisPrompt } from "./spec-analysis.js";
import { loadStack } from "./stack.js";
import { resolveIdent, WorkTree } from "./work-tree.js";

export interface ContainerFlowOptions {
  stacksDir: string;
  /** コンテナや docker の出力 */
  onLine: (line: string) => void;
  prepareImage?: PrepareImage;
  /** Claude の 1 回の実行を打ち切る時間 */
  claudeTimeoutMs?: number;
  /** テストなどの 1 回の実行を打ち切る時間 */
  commandTimeoutMs?: number;
  /** push をやり直すまでの時間 */
  pushRetryMs?: number[];
}

/** コンテナを用意し、その中で開発フローを実行する。終わり方によらず、コンテナを消してから戻る。 */
export function containerFlow(opts: ContainerFlowOptions): Flow {
  return async (ctx) => {
    const { req, signal } = ctx;
    const loaded = loadStack(opts.stacksDir, req.stack);
    if (!loaded.ok) throw new RunFailure("STACK_INVALID", `スタック定義を使えません: ${req.stack}\n${loaded.errors.join("\n")}`, false);
    const { stack } = loaded;
    const stackFile = (path?: string) => (path === undefined ? undefined : readFileSync(join(opts.stacksDir, req.stack, path), "utf8"));
    const selected = selectAuth(process.env);
    if (!selected) throw new RunFailure("AUTH_MISSING", `Claude の認証情報がありません。${AUTH_ENV.join(" か ")} を設定してください`, false);
    const auth = selected;
    const log = (message: string) => ctx.emit({ type: "log", level: "info", message });
    const warn = (message: string) => ctx.emit({ type: "log", level: "warn", message });
    // 時間のかかるコンテナの用意より先に確かめる
    const tree = await WorkTree.open(req.workdir, await resolveIdent(req.workdir));
    await tree.checkSpecCommitted(req.specPath);
    /** コミットされなかった変更を残すと、オーケストレーターが人の変更を取り込むときに失敗しうる */
    const stash = async () => {
      if (!(await tree.stashLeftovers(`asbx: ${req.runId} の書きかけ`))) return;
      forgetSetup(req.outputDir); // setup が作ったファイルも退避したかもしれない
      warn("コミットされていない変更を git stash に退避しました");
    };
    await stash();
    const specText = readSpec(req);
    checkResolutions(req, specText, warn);
    const protect = await tree.specFiles(req.specPath);
    /** 通信の失敗は、間を空けてやり直す */
    const push = async () => {
      for (const wait of [...(opts.pushRetryMs ?? [5_000, 20_000]), null]) {
        try {
          const { sha, pushed } = await tree.push(req.git.branch, signal);
          ctx.update({ pushedSha: sha });
          if (pushed) ctx.emit({ type: "pushed", branch: req.git.branch, sha });
          return;
        } catch (e) {
          signal.throwIfAborted();
          if (wait === null || !(e instanceof RunFailure && e.retryable)) throw e;
          warn(`${e.message}\n${wait / 1000} 秒後にやり直します`);
          await sleep(wait, undefined, { signal });
        }
      }
    };
    const result = await runInContainer().finally(async () => {
      // 退避できなくても結果は変えない。次の起動でやり直す
      await stash().catch((e: Error) => warn(`書きかけを退避できません: ${e.message}`));
    }).catch(async (e) => {
      await pushQuietly();
      throw e;
    });
    if (result.state !== "approved") {
      await pushQuietly();
      return result;
    }
    await ctx.phase("finalize", push);
    // PR の作成ができるまで、成功と誤解されないよう、再試行しない失敗で終える
    throw new RunFailure("NOT_IMPLEMENTED", "レビューで承認され、push しましたが、PR の作成は未実装です（#18）", false);

    /** 途中までの作業も人が見られるようにする（D28）。失敗しても、終わり方は変えない。中断では猶予が短いので push しない。 */
    async function pushQuietly(): Promise<void> {
      if (signal.aborted) return;
      await push().catch((e: Error) => warn(`途中までのコミットを push できません: ${e.message}`));
    }

    async function runInContainer(): Promise<Outcome | { state: "approved" }> {
      const sandbox = await Sandbox.start({ req, stack, auth, signal, onLine: opts.onLine, log, prepareImage: opts.prepareImage });
      try {
        log("コンテナの準備ができました");
        const conventions = stackFile(stack.conventions);
        const loop = new ImplLoop({
          ctx, sandbox, tree, stack, auth, specText, conventions, protect, log, warn,
          prompt: (phase) => stackFile(stack.prompts[phase]),
          claudeTimeoutMs: opts.claudeTimeoutMs, commandTimeoutMs: opts.commandTimeoutMs,
        });
        await loop.prepare();
        if (req.loopStart === 0) {
          const { blockers } = await ctx.phase("spec_analysis", () =>
            askClaude(sandbox, {
              systemPrompt: specAnalysisPrompt(stackFile(stack.prompts.spec_analysis)),
              input: phaseInput(req, specText, conventions),
              output: SpecAnalysis,
              access: "read",
              auth,
              signal,
              timeoutMs: opts.claudeTimeoutMs ?? 20 * 60_000,
              log,
            }),
          );
          if (blockers.length > 0) return { state: "blocked", blockers: renameAnswered(blockers, req.resolutions) };
        } else {
          // 仕様分析は済んでいる。書きかけの実装を見て、再開のたびに新しい質問で止まらないようにする
          log(`ループ ${req.loopStart} から再開するため、仕様分析を省きます`);
        }
        return await loop.run();
      } finally {
        // 消せなくても結果は変えない。残ったものは次の起動で消す
        await sandbox.remove().catch((e: Error) => warn(e.message));
      }
    }
  };
}
