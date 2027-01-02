import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { z } from "zod";
import { t } from "./lang.js";
import { SCHEMA_VERSION, Status } from "./schema.js";

/** setup が成功したときのハッシュ。コンテナから書き換えられないよう、マウントしない outputDir に置く */
export const SETUP_HASH_FILE = "setup-hash";

/** 次の起動で setup をやり直させる。作業ツリーの変更を捨てたら呼ぶ（setup が作ったファイルも消えたかもしれない） */
export const forgetSetup = (outputDir: string) => rmSync(join(outputDir, SETUP_HASH_FILE), { force: true });

/** status.json があるのに読めない。「無い」と扱うと、質問や PR が黙って失われる */
export class StatusUnreadableError extends Error {
  constructor(
    readonly path: string,
    readonly reason: string,
  ) {
    super(t(`status.json を読めません: ${path}: ${reason}`, `Cannot read status.json: ${path}: ${reason}`));
  }
}

/** status.json を読めないときに、人に確かめてもらうこと */
export const CHECK_SNPA_VERSIONS = t(
  "snpa の版が混ざっていないかを確かめてください（status.json を書いた CLI が読む側より新しいと、読めないことがあります）。",
  "Check that you are not mixing snpa versions (status.json may be unreadable if the CLI that wrote it is newer than the one reading it).",
);

/** status.json を読む。無ければ null、読めない・壊れている・契約違反なら StatusUnreadableError。 */
export function loadStatus(outputDir: string): Status | null {
  const p = join(outputDir, "status.json");
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(p, "utf8"));
  } catch (e) {
    const { code } = e as NodeJS.ErrnoException;
    if (code === "ENOENT") return null;
    // JSON.parse の文は中身の一部を含むので、出さない
    throw new StatusUnreadableError(p, code ? t(`ファイルを読めません（${code}）`, `cannot read the file (${code})`) : t("JSON ではありません", "not JSON"));
  }
  const r = Status.safeParse(value);
  if (r.success) return r.data;
  throw new StatusUnreadableError(p, r.error.issues.slice(0, 5).map((i) => `${i.path.join(".") || t("(全体)", "(root)")}: ${i.message}`).join(t("、", ", ")));
}

/** 表示など、読めなくても何も決めないところで使う。無い場合も読めない場合も null。 */
export function readStatus(outputDir: string): Status | null {
  try {
    return loadStatus(outputDir);
  } catch (e) {
    if (e instanceof StatusUnreadableError) return null;
    throw e;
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
