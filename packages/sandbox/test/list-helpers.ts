/** テスト用: 複数の run の一覧（status <dir>... と status --all）の、run の記録を作る手段と、画面の再現 */
import { appendFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeClosed, writeStatusAtomic, writeStop, type Status, type Stop, type StopClosed } from "@snpa/common";

export const MINUTE = 60_000;
export const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
export const tmp = () => mkdtempSync(join(tmpdir(), "status-list-"));

const runIdOf = (runDir: string) => runDir.split("/").at(-1)!.replace(/[^A-Za-z0-9._-]/g, "-");

/** <runDir>/out/status.json を書く。指定が無ければ、実行中の run */
export function putStatus(runDir: string, over: Partial<Status> = {}): Status {
  return writeStatusAtomic(join(runDir, "out"), {
    schemaVersion: 1, runId: runIdOf(runDir), state: "running", phase: "prod_impl", loop: { current: 2, max: 5 }, branch: "ai/x",
    headSha: null, pushedSha: null, pr: null, blockers: [], lastReview: null, startedAt: ago(60 * MINUTE), updatedAt: ago(0),
    finishedAt: null, heartbeatAt: ago(0), exitCode: null, error: null, artifacts: { eventsLog: "events.jsonl" }, ...over,
  });
}

export const ended = (state: Status["state"], finishedMsAgo = MINUTE): Partial<Status> => ({
  state, finishedAt: ago(finishedMsAgo), exitCode: state === "succeeded" ? 0 : 10,
});
export const prOf = (number: number) => ({ url: `https://github.com/your-org/your-repo/pull/${number}`, number });

export function putEvents(runDir: string, ...events: object[]) {
  mkdirSync(join(runDir, "out"), { recursive: true });
  const base = { schemaVersion: 1, runId: runIdOf(runDir), ts: ago(0) };
  appendFileSync(join(runDir, "out", "events.jsonl"), events.map((e, seq) => `${JSON.stringify({ ...base, seq, ...e })}\n`).join(""));
}

export const question = (id: string, text = `質問の本文-${id}`) => ({ id, kind: "other" as const, question: text, evidence: "", impact: "", options: [] });

export function putStop(runDir: string, over: Partial<Parameters<typeof writeStop>[1]> = {}): Stop {
  mkdirSync(runDir, { recursive: true });
  const kind = over.kind ?? "blocked";
  return writeStop(runDir, {
    runId: runIdOf(runDir), createdAt: ago(12 * MINUTE), kind, message: "停止理由の本文", allowedActions: ["resume", "abort"],
    blockers: kind === "blocked" ? [question("q1"), question("q2")] : [], ...over,
  });
}

export function close(runDir: string, stop: Stop, reason: StopClosed["reason"], closedMsAgo = MINUTE) {
  writeClosed(runDir, { stopId: stop.stopId, closedAt: ago(closedMsAgo), reason, ...(reason === "resumed" || reason === "aborted" ? { replyId: "001" } : {}) });
}

export function write(path: string, text: string) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
}

/** 中身の一覧。読むだけであることを確かめる */
export function snapshot(dir: string): string[] {
  return readdirSync(dir).sort().flatMap((name) => {
    const path = join(dir, name);
    const s = lstatSync(path);
    if (s.isSymbolicLink()) return [`${path} -> ${readlinkSync(path)}`];
    return s.isDirectory() ? [`${path}/`, ...snapshot(path)] : [`${path} ${s.mtimeMs} ${readFileSync(path, "utf8")}`];
  });
}

/** 名前の直後が名前の続きでない行。issue-1 と issue-12 を取り違えない */
export const linesOf = (text: string, name: string) =>
  text.split("\n").filter((l) => new RegExp(`(^|[^\\w.-])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^\\w./-])`).test(l));

const WIDE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]|\p{Emoji_Presentation}/u;

export interface Screen {
  /** 今の画面の文字 */
  text: string;
  /** 右端を超えて折り返した回数（画面の書き換えをまたいで数える） */
  wrapped: number;
}

/** 端末の出力から、今の画面を作る。カーソルの移動、消去、別画面への切り替え、折り返し、スクロールに対応する */
export function screen(raw: string, cols: number, rows: number): Screen {
  const blank = () => Array.from({ length: rows }, () => Array<string>(cols).fill(" "));
  let grid = blank();
  let main: typeof grid | null = null;
  let [x, y, savedX, savedY, wrapped] = [0, 0, 0, 0, 0];
  const newline = () => {
    if (y < rows - 1) y++;
    else {
      grid.shift();
      grid.push(Array<string>(cols).fill(" "));
    }
  };
  const clamp = (n: number, max: number) => Math.min(Math.max(n, 0), max - 1);
  const token = /\x1b\[([?0-9;]*)([@-~])|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b([78])|\x1b.|([\s\S])/gu;
  for (const [, params, final, esc, char] of raw.matchAll(token)) {
    if (esc === "7") [savedX, savedY] = [x, y];
    else if (esc === "8") [x, y] = [savedX, savedY];
    else if (final !== undefined) {
      if (params!.startsWith("?")) {
        if (/^\?(1049|1047|47)$/.test(params!)) {
          if (final === "h" && !main) [main, grid] = [grid, blank()];
          else if (final === "l" && main) [grid, main] = [main, null];
        }
        continue;
      }
      const [a = 0, b = 0] = params!.split(";").map(Number);
      const n = a || 1;
      if (final === "A") y = clamp(y - n, rows);
      else if (final === "B") y = clamp(y + n, rows);
      else if (final === "C") x = clamp(x + n, cols);
      else if (final === "D") x = clamp(x - n, cols);
      else if (final === "E") [x, y] = [0, clamp(y + n, rows)];
      else if (final === "F") [x, y] = [0, clamp(y - n, rows)];
      else if (final === "G") x = clamp(n - 1, cols);
      else if (final === "H" || final === "f") [x, y] = [clamp((b || 1) - 1, cols), clamp(n - 1, rows)];
      else if (final === "K") grid[y]!.fill(" ", a === 0 ? x : 0, a === 1 ? x + 1 : cols);
      else if (final === "J") {
        if (a === 0) { grid[y]!.fill(" ", x); grid.slice(y + 1).forEach((r) => r.fill(" ")); }
        else if (a === 1) { grid[y]!.fill(" ", 0, x + 1); grid.slice(0, y).forEach((r) => r.fill(" ")); }
        else if (a === 2) grid.forEach((r) => r.fill(" "));
      } else if (final === "s") [savedX, savedY] = [x, y];
      else if (final === "u") [x, y] = [savedX, savedY];
    } else if (char === "\r") x = 0;
    else if (char === "\n") newline();
    else if (char !== undefined && char >= " " && !/\p{Mark}|[\u200c\u200d\ufe0f]/u.test(char)) {
      const width = WIDE.test(char) ? 2 : 1;
      if (x + width > cols) {
        wrapped++;
        x = 0;
        newline();
      }
      grid[y]![x] = char;
      if (width === 2) grid[y]![x + 1] = "";
      x += width;
    }
  }
  return { text: grid.map((r) => r.join("").trimEnd()).join("\n").trimEnd(), wrapped };
}
