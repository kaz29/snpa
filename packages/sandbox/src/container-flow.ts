import { Sandbox } from "./container.js";
import { RunFailure, type Flow } from "./flow.js";
import type { PrepareImage } from "./image.js";
import { loadStack } from "./stack.js";

export interface ContainerFlowOptions {
  stacksDir: string;
  /** コンテナや docker の出力 */
  onLine: (line: string) => void;
  prepareImage?: PrepareImage;
}

/** コンテナを用意し、その中で開発フローを実行する。終わり方によらず、コンテナを消してから戻る。 */
export function containerFlow(opts: ContainerFlowOptions): Flow {
  return async (ctx) => {
    const { req, signal } = ctx;
    const loaded = loadStack(opts.stacksDir, req.stack);
    if (!loaded.ok) throw new RunFailure("STACK_INVALID", `スタック定義を使えません: ${req.stack}\n${loaded.errors.join("\n")}`, false);

    const log = (message: string) => ctx.emit({ type: "log", level: "info", message });
    const sandbox = await Sandbox.start({ req, stack: loaded.stack, signal, onLine: opts.onLine, log, prepareImage: opts.prepareImage });
    try {
      log("コンテナの準備ができました");
      // フェーズの実装（#15〜#18）ができるまで、成功と誤解されないよう、再試行しない失敗で終える
      throw new RunFailure("NOT_IMPLEMENTED", "開発フローは未実装です（docs/cli-spec.md）", false);
    } finally {
      // 消せなくても結果は変えない。残ったものは次の起動で消す
      await sandbox.remove().catch((e: Error) => ctx.emit({ type: "log", level: "warn", message: e.message }));
    }
  };
}
