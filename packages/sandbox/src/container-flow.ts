import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AUTH_ENV, selectAuth } from "./auth.js";
import { askClaude } from "./claude.js";
import { Sandbox } from "./container.js";
import { RunFailure, type Flow } from "./flow.js";
import type { PrepareImage } from "./image.js";
import { readSpec, SpecAnalysis, specAnalysisInput, specAnalysisPrompt } from "./spec-analysis.js";
import { loadStack } from "./stack.js";

export interface ContainerFlowOptions {
  stacksDir: string;
  /** コンテナや docker の出力 */
  onLine: (line: string) => void;
  prepareImage?: PrepareImage;
  /** Claude の 1 回の実行を打ち切る時間 */
  claudeTimeoutMs?: number;
}

/** コンテナを用意し、その中で開発フローを実行する。終わり方によらず、コンテナを消してから戻る。 */
export function containerFlow(opts: ContainerFlowOptions): Flow {
  return async (ctx) => {
    const { req, signal } = ctx;
    const loaded = loadStack(opts.stacksDir, req.stack);
    if (!loaded.ok) throw new RunFailure("STACK_INVALID", `スタック定義を使えません: ${req.stack}\n${loaded.errors.join("\n")}`, false);
    const { stack } = loaded;
    const stackFile = (path?: string) => (path === undefined ? undefined : readFileSync(join(opts.stacksDir, req.stack, path), "utf8"));
    const auth = selectAuth(process.env);
    if (!auth) throw new RunFailure("AUTH_MISSING", `Claude の認証情報がありません。${AUTH_ENV.join(" か ")} を設定してください`, false);
    const specText = readSpec(req); // 時間のかかるコンテナの用意より先に確かめる

    const log = (message: string) => ctx.emit({ type: "log", level: "info", message });
    const sandbox = await Sandbox.start({ req, stack, signal, onLine: opts.onLine, log, prepareImage: opts.prepareImage });
    try {
      log("コンテナの準備ができました");
      const { blockers } = await ctx.phase("spec_analysis", () =>
        askClaude(sandbox, {
          systemPrompt: specAnalysisPrompt(stackFile(stack.prompts.spec_analysis)),
          input: specAnalysisInput(req, specText, stackFile(stack.conventions)),
          output: SpecAnalysis,
          auth,
          signal,
          timeoutMs: opts.claudeTimeoutMs ?? 20 * 60_000,
          log,
        }),
      );
      if (blockers.length > 0) return { state: "blocked", blockers };
      // 続きのフェーズ（#17、#18）ができるまで、成功と誤解されないよう、再試行しない失敗で終える
      throw new RunFailure("NOT_IMPLEMENTED", "不明点はありませんでしたが、実装のフェーズは未実装です（docs/cli-spec.md）", false);
    } finally {
      // 消せなくても結果は変えない。残ったものは次の起動で消す
      await sandbox.remove().catch((e: Error) => ctx.emit({ type: "log", level: "warn", message: e.message }));
    }
  };
}
