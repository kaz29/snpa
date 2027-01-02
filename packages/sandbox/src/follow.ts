import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isTty, parseEventsJsonl, readStatus, t, useColor, type Phase, type RunEvent, type Status } from "@snpa/common";
import type { Redact } from "./redact.js";
import { createEventFormatter, duration, formatReport, isAlive, loadReport, PHASE, staleLine } from "./status.js";

/* status --follow（docs/human-cli.md）。run のファイルは読むだけ */

/** 端末ではスピナーを動かすので、短くする */
const TTY_INTERVAL_MS = 100;
const INTERVAL_MS = 500;
const SPINNER = [..."⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"];

/** 呼ぶたびに、前回より後に書き終わった行の出来事を返す */
function tail(path: string): () => RunEvent[] {
  let offset = 0;
  let rest = Buffer.alloc(0); // 書きかけの行。文字の途中で切れることもあるので、バイトで持つ
  return () => {
    let fd: number | undefined;
    try {
      fd = openSync(path, "r");
      const { size } = fstatSync(fd);
      if (size < offset) [offset, rest] = [0, Buffer.alloc(0)]; // 作り直された
      const added = Buffer.alloc(size - offset);
      const read = readSync(fd, added, 0, added.length, offset);
      offset += read;
      const data = Buffer.concat([rest, added.subarray(0, read)]);
      const end = data.lastIndexOf("\n") + 1;
      rest = data.subarray(end);
      return parseEventsJsonl(data.subarray(0, end).toString("utf8")).events;
    } catch {
      return []; // まだ無いか、一時的に読めない。次の回に読む
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  };
}

function progress({ phase, loop, startedAt }: Status, started: { phase: Phase; ts: string } | null): string {
  const since = started && started.phase === phase ? started.ts : startedAt;
  const round = loop.current > 0 ? t(`ループ ${loop.current}/${loop.max}、`, `loop ${loop.current}/${loop.max}, `) : "";
  const name = phase ? PHASE[phase] : t("準備", "preparation");
  const elapsed = duration(Date.now() - Date.parse(since));
  return t(`${name}中（${round}${elapsed}経過）`, `In progress: ${name} (${round}${elapsed} elapsed)`);
}

/** 折り返すと行を消しきれず残骸がたまるので、端末の幅に収める。幅が分からなければ切らない */
export function fitWidth(text: string, columns: number | undefined): string {
  if (!columns) return text;
  let width = 0;
  let fitted = "";
  for (const char of text) {
    width += char <= "\x7f" ? 1 : 2; // スピナーの点字は 1 桁だが、多めに数える分には折り返さない
    if (width >= columns) break;
    fitted += char;
  }
  return fitted;
}

/**
 * Ctrl+C まで、直近の起動からの出来事を流し続けて、0 を返す。
 * 始めたときに status.json が読めなければ、理由を例外で返す。
 */
export async function followRun(dir: string, redact: Redact): Promise<number> {
  loadReport(dir);
  const outputDir = resolve([dir, join(dir, "out")].find((d) => readStatus(d))!);
  const tty = isTty();
  const options = { redact, color: useColor() };
  const format = createEventFormatter(outputDir, options);
  const read = tail(join(outputDir, "events.jsonl"));

  const ac = new AbortController();
  const stop = () => ac.abort();
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const signal of signals) process.on(signal, stop);
  process.stdout.on("error", stop); // パイプの先が閉じた。後から届くエラーもあるので、外さない

  let spinning = false;
  const clearSpinner = () => {
    if (spinning) process.stdout.write("\r\x1b[2K\x1b[?25h");
    spinning = false;
  };
  const print = (text: string) => {
    clearSpinner();
    process.stdout.write(`${text}\n`);
  };

  let started: { phase: Phase; ts: string } | null = null;
  let shown = ""; // 表示した終わり方。同じものを何度も出さない
  let stale = false;
  try {
    for (let tick = 0; !ac.signal.aborted; tick++) {
      // 状態を先に読む。終わった run は、出来事をすべて書いてから status.json を書くので、結果が出来事より先に出ない
      const status = readStatus(outputDir);
      let events = read();
      // events.jsonl は起動をまたいで追記される。始めたときは、直近の起動だけを出す
      if (tick === 0) events = events.slice(Math.max(0, events.map((e) => e.type).lastIndexOf("run_started")));
      for (const e of events) {
        if (e.type === "run_started") started = null;
        else if (e.type === "phase_started") started = e;
        const text = format(e);
        if (text !== null) print(text);
      }

      // 起動し直しの間は status.json が読めないことがある。読めるまで何も決めない
      if (status) {
        const silent = status.state === "running" && !isAlive(status);
        if (silent && !stale) print(staleLine(new Date(), options));
        stale = silent;
        if (status.state !== "running" && shown !== `${status.state} ${status.finishedAt}`) {
          try {
            const report = loadReport(outputDir);
            if (report.status.state !== "running") {
              print(`\n${redact(formatReport(report))}\n`);
              shown = `${report.status.state} ${report.status.finishedAt}`;
            }
          } catch {
            // 読んだ直後に消えた。次の回に出す
          }
        }
      }

      if (tty && status?.state === "running" && !stale) {
        process.stdout.write(`${spinning ? "" : "\x1b[?25l"}\r\x1b[2K${fitWidth(`${SPINNER[tick % SPINNER.length]} ${progress(status, started)}`, process.stdout.columns)}`);
        spinning = true;
      } else clearSpinner();

      await sleep(tty ? TTY_INTERVAL_MS : INTERVAL_MS, undefined, { signal: ac.signal }).catch(() => {});
    }
  } finally {
    clearSpinner();
    for (const signal of signals) process.off(signal, stop);
  }
  return 0;
}
