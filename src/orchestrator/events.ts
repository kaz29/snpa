import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { OrchestratorEvent, SCHEMA_VERSION } from "../schema.js";

/** orchestrator-events.jsonl の書き手（このプロセスだけが書く＝単一ライター）。 */
export class OrchestratorEvents {
  private seqs = new Map<string, number>();

  constructor(
    private readonly runsRoot: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private path(runId: string) {
    return join(this.runsRoot, runId, "orchestrator-events.jsonl");
  }

  private nextSeq(runId: string): number {
    let seq = this.seqs.get(runId);
    if (seq === undefined) {
      const p = this.path(runId);
      seq = existsSync(p) ? readFileSync(p, "utf8").split("\n").filter(Boolean).length : 0; // 再起動後も連番を継続
    }
    this.seqs.set(runId, seq + 1);
    return seq;
  }

  emit(runId: string, event: { type: string } & Record<string, unknown>): void {
    const parsed = OrchestratorEvent.parse({
      schemaVersion: SCHEMA_VERSION,
      runId,
      seq: this.nextSeq(runId),
      ts: this.now().toISOString(),
      ...event,
    });
    const p = this.path(runId);
    mkdirSync(dirname(p), { recursive: true });
    appendFileSync(p, JSON.stringify(parsed) + "\n");
  }
}
