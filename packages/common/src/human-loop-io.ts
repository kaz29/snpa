import { randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { Receipt, Reply, SeqId, Stop, StopClosed, StopDraft } from "./human-loop.js";
import { t } from "./lang.js";
import { OrchestratorEvent, SCHEMA_VERSION } from "./schema.js";

/* stops / replies / receipts の読み書き。runDir は runs/<runId>。書いたファイルは変更も上書きもしない。 */

const stopsDir = (runDir: string) => join(runDir, "stops");
const repliesDir = (runDir: string) => join(runDir, "replies");
const receiptsDir = (runDir: string) => join(runDir, "receipts");

/** 読み取り結果。不正なファイルは例外にせず error に理由を入れる。 */
export type Loaded<T> = { ok: true; value: T } | { ok: false; error: string };

export interface StopEntry {
  stopId: string;
  stop: Loaded<Stop>;
  /** 回答案。無ければ null */
  draft: Loaded<StopDraft> | null;
  /** 解決の記録。null なら未解決。中身が壊れていても、ファイルがあれば解決済みとして扱う */
  closed: Loaded<StopClosed> | null;
}
export interface ReplyEntry {
  replyId: string;
  reply: Loaded<Reply>;
  /** 回答先の停止。回答が不正でも、読み取れれば入れる（最新の回答の判定に使う） */
  stopId: string | null;
}
export interface ReceiptEntry {
  replyId: string;
  receipt: Loaded<Receipt>;
}

/* ----------------------------- 書き込み ----------------------------- */

/**
 * 一時ファイルに書き切ってから link() で正式な名前を付ける。既にあれば書かずに false を返す。
 * rename は既存のファイルを上書きするので使わない。
 */
function writeNew(dir: string, name: string, data: unknown): boolean {
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.${name}.${randomUUID()}.tmp`);
  try {
    const fd = openSync(tmp, "wx");
    try {
      writeFileSync(fd, JSON.stringify(data, null, 2) + "\n");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    linkSync(tmp, join(dir, name));
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw e;
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** 最大の連番の次から採番して書く。先に取られていれば、その次の番号でやり直す。 */
function writeNumbered(dir: string, dataFor: (id: string) => unknown): string {
  // 不正なファイルや、回答案・解決の記録だけが残った番号も使用済みとして数える
  for (let n = Math.max(0, ...listFiles(dir).map((f) => Number(f.id))) + 1; ; n++) {
    const id = String(n).padStart(3, "0");
    if (writeNew(dir, `${id}.json`, dataFor(id))) return id;
  }
}

/** 停止を記録する。stopId と uid はここで決める。 */
export function writeStop(runDir: string, input: Omit<z.input<typeof Stop>, "schemaVersion" | "stopId" | "uid">): Stop {
  const uid = randomUUID();
  let stop!: Stop;
  writeNumbered(stopsDir(runDir), (stopId) => (stop = Stop.parse({ ...input, schemaVersion: SCHEMA_VERSION, stopId, uid })));
  return stop;
}

/** 回答を書く。replyId はここで決める。 */
export function writeReply(runDir: string, input: Omit<z.input<typeof Reply>, "schemaVersion">): { replyId: string; reply: Reply } {
  const reply = Reply.parse({ ...input, schemaVersion: SCHEMA_VERSION });
  return { replyId: writeNumbered(repliesDir(runDir), () => reply), reply };
}

/** 回答案を書く。既にあれば書かずに false を返す。 */
export function writeDraft(runDir: string, input: Omit<z.input<typeof StopDraft>, "schemaVersion">): boolean {
  const draft = StopDraft.parse({ ...input, schemaVersion: SCHEMA_VERSION });
  return writeNew(stopsDir(runDir), `${draft.stopId}.draft.json`, draft);
}

/** 停止が解決したことを記録する。既にあれば書かずに false を返す。 */
export function writeClosed(runDir: string, input: Omit<z.input<typeof StopClosed>, "schemaVersion">): boolean {
  const closed = StopClosed.parse({ ...input, schemaVersion: SCHEMA_VERSION });
  return writeNew(stopsDir(runDir), `${closed.stopId}.closed.json`, closed);
}

/** 回答の処理結果を書く。既にあれば書かずに false を返す。 */
export function writeReceipt(runDir: string, input: Omit<z.input<typeof Receipt>, "schemaVersion">): boolean {
  const receipt = Receipt.parse({ ...input, schemaVersion: SCHEMA_VERSION });
  return writeNew(receiptsDir(runDir), `${receipt.replyId}.json`, receipt);
}

/* ----------------------------- 読み取り ----------------------------- */

type FileKind = "main" | "draft" | "closed";

/** 対象の名前のファイルだけを連番順に返す。それ以外（一時ファイルなど）は無視する。 */
function listFiles(dir: string): { id: string; kind: FileKind }[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .flatMap((name) => {
      const m = /^(\d+)(?:\.(draft|closed))?\.json$/.exec(name);
      return m && SeqId.safeParse(m[1]).success ? [{ id: m[1]!, kind: (m[2] ?? "main") as FileKind }] : [];
    })
    .sort((a, b) => Number(a.id) - Number(b.id));
}

function readJson(path: string): Loaded<unknown> {
  try {
    return { ok: true, value: JSON.parse(readFileSync(path, "utf8")) };
  } catch (e) {
    return { ok: false, error: t(`読み取れません: ${(e as Error).message}`, `Cannot read: ${(e as Error).message}`) };
  }
}

function validate<S extends z.ZodType>(raw: Loaded<unknown>, schema: S): Loaded<z.infer<S>> {
  if (!raw.ok) return raw;
  const r = schema.safeParse(raw.value);
  return r.success ? { ok: true, value: r.data } : { ok: false, error: z.prettifyError(r.error) };
}

/** 中身の連番がファイル名と違うものは不正とする。 */
function matching<T>(loaded: Loaded<T>, key: string, actual: (v: T) => string, id: string): Loaded<T> {
  if (!loaded.ok || actual(loaded.value) === id) return loaded;
  return { ok: false, error: t(`${key} がファイル名と一致しません（ファイル名: ${id}、中身: ${actual(loaded.value)}）`, `${key} does not match the file name (file name: ${id}, content: ${actual(loaded.value)})`) };
}

/** 停止を連番順に読む。停止の本体が無く、回答案や解決の記録だけがある番号も、不正な停止として返す。 */
export function readStops(runDir: string): StopEntry[] {
  const dir = stopsDir(runDir);
  const kinds = new Map<string, Set<FileKind>>();
  for (const f of listFiles(dir)) kinds.set(f.id, (kinds.get(f.id) ?? new Set()).add(f.kind));
  return [...kinds].map(([stopId, has]) => {
    const load = <S extends z.ZodType<{ stopId: string }>>(name: string, schema: S) =>
      matching(validate(readJson(join(dir, name)), schema), "stopId", (v) => v.stopId, stopId);
    return {
      stopId,
      stop: has.has("main") ? load(`${stopId}.json`, Stop) : { ok: false, error: t(`${stopId}.json がありません`, `${stopId}.json does not exist`) },
      draft: has.has("draft") ? load(`${stopId}.draft.json`, StopDraft) : null,
      closed: has.has("closed") ? load(`${stopId}.closed.json`, StopClosed) : null,
    };
  });
}

/** 回答を連番順に読む。 */
export function readReplies(runDir: string): ReplyEntry[] {
  const dir = repliesDir(runDir);
  return listFiles(dir)
    .filter((f) => f.kind === "main")
    .map(({ id }) => {
      const raw = readJson(join(dir, `${id}.json`));
      const target = raw.ok ? z.object({ stopId: SeqId }).safeParse(raw.value) : null;
      return { replyId: id, reply: validate(raw, Reply), stopId: target?.success ? target.data.stopId : null };
    });
}

/** 回答の処理結果を連番順に読む。 */
export function readReceipts(runDir: string): ReceiptEntry[] {
  const dir = receiptsDir(runDir);
  return listFiles(dir)
    .filter((f) => f.kind === "main")
    .map(({ id }) => ({
      replyId: id,
      receipt: matching(validate(readJson(join(dir, `${id}.json`)), Receipt), "replyId", (v) => v.replyId, id),
    }));
}

/** orchestrator-events.jsonl を読む。表示に添えるためだけに使うので、壊れた行は飛ばし、読めなければ空にする */
export function readOrchestratorEvents(runDir: string): OrchestratorEvent[] {
  let text: string;
  try {
    text = readFileSync(join(runDir, "orchestrator-events.jsonl"), "utf8");
  } catch {
    return [];
  }
  return text.split("\n").flatMap((line) => {
    try {
      const r = OrchestratorEvent.safeParse(JSON.parse(line));
      return r.success ? [r.data] : [];
    } catch {
      return [];
    }
  });
}
