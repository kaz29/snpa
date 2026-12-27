import { join } from "node:path";
import { JsonlEventWriter, OrchestratorEvent } from "@snpa/common";

/** orchestrator-events.jsonl の書き手（このプロセスだけが書く＝単一ライター）。run ごとに1つ。 */
export class OrchestratorEvents {
  private writers = new Map<string, JsonlEventWriter>();

  constructor(
    private readonly runsRoot: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  emit(runId: string, event: { type: string } & Record<string, unknown>): void {
    let w = this.writers.get(runId);
    if (!w) {
      w = new JsonlEventWriter({
        path: join(this.runsRoot, runId, "orchestrator-events.jsonl"),
        runId,
        schema: OrchestratorEvent,
        now: this.now,
      });
      this.writers.set(runId, w);
    }
    w.emit(event);
  }

  /** run のファイルを消したときに呼ぶ。同じ runId で始め直したら、seq を 0 から数える。 */
  forget(runId: string): void {
    this.writers.delete(runId);
  }
}
