import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { z } from "zod";
import { SCHEMA_VERSION, Status } from "./schema.js";

/** setup が成功したときのハッシュ。コンテナから書き換えられないよう、マウントしない outputDir に置く */
export const SETUP_HASH_FILE = "setup-hash";

/** 次の起動で setup をやり直させる。作業ツリーの変更を捨てたら呼ぶ（setup が作ったファイルも消えたかもしれない） */
export const forgetSetup = (outputDir: string) => rmSync(join(outputDir, SETUP_HASH_FILE), { force: true });

/** status.json を読む。無い・壊れている・契約違反の場合は null。 */
export function readStatus(outputDir: string): Status | null {
  const p = join(outputDir, "status.json");
  if (!existsSync(p)) return null;
  try {
    const r = Status.safeParse(JSON.parse(readFileSync(p, "utf8")));
    return r.success ? r.data : null;
  } catch {
    return null;
  }
}

/** status.json を契約で検証してから原子的に書く（tmp に書いて rename）。 */
export function writeStatusAtomic(outputDir: string, status: z.input<typeof Status>): Status {
  const parsed = Status.parse(status);
  mkdirSync(outputDir, { recursive: true });
  const tmp = join(outputDir, "status.json.tmp");
  writeFileSync(tmp, JSON.stringify(parsed, null, 2));
  renameSync(tmp, join(outputDir, "status.json"));
  return parsed;
}

/**
 * JSONL イベントログの書き手。契約スキーマで検証し、seq を単調増加させる。
 * 既存ファイルがあれば行数から seq を継続する（再起動・resume 後も連番が途切れない）。
 * events.jsonl（sandbox 側）と orchestrator-events.jsonl（オーケストレーター側）で共用する。
 */
export class JsonlEventWriter {
  private seq: number;

  constructor(
    private readonly o: {
      path: string;
      runId: string;
      schema: z.ZodType;
      now?: () => Date;
    },
  ) {
    this.seq = existsSync(o.path) ? readFileSync(o.path, "utf8").split("\n").filter(Boolean).length : 0;
  }

  /** 書いたイベント（schema で検証済み）を返す */
  emit(event: { type: string } & Record<string, unknown>): unknown {
    const parsed = this.o.schema.parse({
      schemaVersion: SCHEMA_VERSION,
      runId: this.o.runId,
      seq: this.seq,
      ts: (this.o.now ?? (() => new Date()))().toISOString(),
      ...event,
    });
    mkdirSync(dirname(this.o.path), { recursive: true });
    appendFileSync(this.o.path, JSON.stringify(parsed) + "\n");
    this.seq++; // 検証・書き込みに成功してから進める
    return parsed;
  }
}
