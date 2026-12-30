/** テスト用: snpa の出力（端末の制御文字を含むことがある）を読み解き、疑似端末で動かす */
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { resolve } from "node:path";

export const BIN = resolve(import.meta.dirname, "../bin/snpa.mjs");

/** 疑似端末は util-linux の script で作る（CI の ubuntu にはある） */
export const noPty = /util-linux/.test(spawnSync("script", ["--version"], { encoding: "utf8" }).stdout ?? "") ? false : "util-linux の script がありません";

const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

export interface Running {
  child: ChildProcess;
  /** ここまでの出力（stdout と stderr） */
  out: () => string;
  alive: () => boolean;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  /** 条件が満たされるまで待つ。先に終了したら失敗 */
  waitFor: (done: (out: string) => boolean, what: string, ms?: number) => Promise<void>;
  /** Ctrl+C */
  interrupt: () => Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const children: ChildProcess[] = [];
export const killAll = () => children.splice(0).forEach((c) => c.kill("SIGKILL"));

/** node のプロセスを起動する。tty なら疑似端末につなぐ */
export function start(args: string[], { tty = false, cols = 160, rows = 50, env = {}, ttyFile }: { tty?: boolean; cols?: number; rows?: number; env?: Record<string, string>; ttyFile?: string } = {}): Running {
  const full: NodeJS.ProcessEnv = { ...process.env, TERM: "xterm-256color", ...env };
  for (const name of ["NO_COLOR", "FORCE_COLOR", "NODE_DISABLE_COLORS"]) if (!(name in env)) delete full[name];
  const child = tty
    ? spawn("script", ["-qfec", `stty cols ${cols} rows ${rows}; ${ttyFile ? `tty > ${quote(ttyFile)}; ` : ""}exec ${[process.execPath, ...args].map(quote).join(" ")}`, "/dev/null"], { env: { ...full, SHELL: "/bin/sh" } })
    : spawn(process.execPath, args, { env: full });
  children.push(child);
  let out = "";
  child.stdout!.setEncoding("utf8").on("data", (d: string) => (out += d));
  child.stderr!.setEncoding("utf8").on("data", (d: string) => (out += d));
  let ended = false;
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((r) => child.on("close", (code, signal) => { ended = true; r({ code, signal }); }));
  const waitFor = async (done: (o: string) => boolean, what: string, ms = 8_000) => {
    const limit = Date.now() + ms;
    while (!done(out)) {
      assert.ok(!ended, `${what}を待つ間に終了しました:\n${out}`);
      assert.ok(Date.now() < limit, `${what}が出ません:\n${out}`);
      await sleep(50);
    }
  };
  const interrupt = async () => {
    if (tty) child.stdin!.write("\x03");
    else child.kill("SIGINT");
    const timer = setTimeout(() => child.kill("SIGKILL"), 8_000);
    const result = await exited;
    clearTimeout(timer);
    return result;
  };
  return { child, out: () => out, alive: () => !ended, exited, waitFor, interrupt };
}

/** 色以外の制御を改行か空にする。行の書き換えの前後が、1 行につながらないようにする */
const lines = (raw: string) =>
  raw
    .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;]*[ABCDEFGHJKf]/g, "\n")
    .replace(/\x1b\[\?[0-9;]*[hl]|\x1b[78]/g, "")
    .split(/\r\n|\r|\n/);

export const stripColor = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
export const plain = (raw: string) => lines(raw).map(stripColor).join("\n");

export interface Block {
  /** 時刻で始まる行と、その字下げされた続き。色は除く */
  text: string;
  /** 色の指定を含む、すべての行 */
  raw: string;
}

/** 出来事の表示を、1 件ずつに分ける */
export function blocks(out: string): Block[] {
  const result: Block[] = [];
  let open = false;
  for (const raw of lines(out)) {
    const text = stripColor(raw);
    if (/^\d\d:\d\d:\d\d /.test(text)) {
      result.push({ text, raw });
      open = true;
    } else if (open && /^ {2,}\S/.test(text)) {
      result.at(-1)!.text += `\n${text}`;
      result.at(-1)!.raw += `\n${raw}`;
    } else if (text !== "") open = false;
    else if (open) result.at(-1)!.raw += raw; // 色を戻すだけの行
  }
  return result;
}

/** 時刻の後の記号（絵文字）。無ければ null */
export function symbolOf({ text }: Block): string | null {
  const rest = text.replace(/^\d\d:\d\d:\d\d\s+/, "");
  const [first] = new Intl.Segmenter().segment(rest);
  return first && /\p{Extended_Pictographic}/u.test(first.segment) ? first.segment : null;
}

export type Color = "blue" | "green" | "red" | "yellow" | "gray" | "other";

export function colorsOf(raw: string): Set<Color> {
  const found = new Set<Color>();
  for (const [, params] of raw.matchAll(/\x1b\[([0-9;]*)m/g)) {
    const codes = params!.split(";").map(Number);
    for (let i = 0; i < codes.length; i++) {
      const c = codes[i]!;
      if (c === 38 && codes[i + 1] === 5) {
        const n = codes[i + 2]!;
        found.add(n === 8 || (n >= 236 && n <= 250) ? "gray" : n % 8 === 4 && n < 16 ? "blue" : n % 8 === 2 && n < 16 ? "green" : n % 8 === 1 && n < 16 ? "red" : n % 8 === 3 && n < 16 ? "yellow" : "other");
        i += 2;
      } else if (c === 34 || c === 94) found.add("blue");
      else if (c === 32 || c === 92) found.add("green");
      else if (c === 31 || c === 91) found.add("red");
      else if (c === 33 || c === 93) found.add("yellow");
      else if (c === 90 || c === 2) found.add("gray");
      else if ((c >= 30 && c <= 38) || (c >= 40 && c <= 48) || (c >= 95 && c <= 97)) found.add("other");
    }
  }
  return found;
}

/** 指定した色が付いていて、ほかの種類の色が混ざらず、表示の終わりで色が戻る。時刻を灰色にするのは妨げない */
export function assertColor({ raw, text }: Block, color: Exclude<Color, "other">) {
  const found = colorsOf(raw);
  assert.ok(found.has(color), `${color} ではありません: ${JSON.stringify(raw)}`);
  assert.deepEqual([...found].filter((c) => c !== color && c !== "gray"), [], `ほかの色があります: ${text}`);
  const last = [...raw.matchAll(/\x1b\[([0-9;]*)m/g)].at(-1)![1]!;
  assert.match(last, /^(0?|39|22)$/, `色が戻っていません: ${JSON.stringify(raw)}`);
}

/** 色の指定 */
export const COLOR_CODE = /\x1b\[(?:[0-9;]*;)?(?:3[0-8]|4[0-8]|9[0-7]|10[0-7])(?:;[0-9;]*)?m/;
/** 改行とタブ以外の制御文字 */
export const CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/;
