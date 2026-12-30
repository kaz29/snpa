import { existsSync, readFileSync, readdirSync, realpathSync, statSync, type Dirent } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { isAlive, isTty, parseEventsJsonl, plainText, readOrchestratorEvents, readStatus, readStops, type Status, type StopEntry, type StopKind } from "@snpa/common";
import { fitWidth } from "./follow.js";
import type { Redact } from "./redact.js";
import { duration, PHASE, START_SYMBOL } from "./status.js";

/* 複数の run の一覧（status <dir>... と status --all。docs/human-cli.md）。run のファイルは読むだけ */

export interface RunsRoot {
  /** run の名前の前に付ける。空なら、dir からの相対パスだけ */
  name: string;
  dir: string;
}

export interface ListOptions {
  redact: Redact;
  follow: boolean;
  /** run の無い置き場を 1 つずつ示す。false なら、全体で 0 件のときだけ示す */
  noteEmpty: boolean;
  /** 一覧の下に常に出す行 */
  notes?: string[];
}

const INTERVAL_MS = 1_000;
/** 完了と終了は、合わせてこの件数だけを出す */
const MAX_CLOSED = 5;
/** owner/repo/runId まで */
const MAX_DEPTH = 3;

/* 並べる順 */
const CATEGORIES = ["waiting", "unreadable", "silent", "running", "preparing", "resume", "done", "ended"] as const;
type Category = (typeof CATEGORIES)[number];
const LABEL: Record<Category, string> = {
  waiting: "回答待ち", unreadable: "記録を読めません", silent: "応答なし", running: "実行中", preparing: "準備中", resume: "再開待ち", done: "完了", ended: "終了",
};
const KIND: Record<StopKind, string> = { blocked: "質問", loop_exceeded: "ループの上限", failed: "失敗", needs_human: "人の対応が必要" };
const RETRYABLE = "失敗（再試行できます）";

interface Row {
  category: Category;
  symbol: string;
  name: string;
  summary: string;
  detail: string;
  /** 完了と終了の新しさ */
  at: number;
}
type State = Omit<Row, "name">;

const row = (category: Category, symbol: string, summary: string, detail = "", at = 0): State => ({ category, symbol, summary, detail, at });
const unreadable = () => row("unreadable", "❓", LABEL.unreadable);

const isFile = (path: string) => statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
const STOP_FILE = /^\d+(\.(draft|closed))?\.json$/;

/** stops という名前のリポジトリや、clone の中のディレクトリと間違えないよう、停止のファイルまで見る */
function hasStops(dir: string): boolean {
  const stops = join(dir, "stops");
  try {
    return readdirSync(stops, { withFileTypes: true }).some((e) => e.isFile() && STOP_FILE.test(e.name));
  } catch {
    // 読めないだけなら、run として「記録を読めません」と出す
    return statSync(stops, { throwIfNoEntry: false })?.isDirectory() ?? false;
  }
}

/** status.json も停止もまだ無い run にあるもの。work は、同じ名前のリポジトリと区別するため、clone かどうかまで見る */
const PREPARING = [["out", "request.json"], ["out", "status.prev.json"], ["state.json"]];
const CLONES = ["work", "work.tmp"];

/** それ自体が run か */
function isRunDir(dir: string): boolean {
  try {
    return (
      isFile(join(dir, "out", "status.json")) || hasStops(dir) ||
      PREPARING.some((path) => isFile(join(dir, ...path))) || CLONES.some((name) => existsSync(join(dir, name, ".git")))
    );
  } catch {
    return false; // たどれない場所は、中を読むときに「記録を読めません」になる
  }
}

/** 重なりを比べるための実体のパス。まだ無い部分は、そのまま足す */
function canonical(path: string): string {
  let base = path;
  const rest: string[] = [];
  while (!existsSync(base) && dirname(base) !== base) {
    rest.unshift(basename(base));
    base = dirname(base);
  }
  try {
    return join(realpathSync.native(base), ...rest);
  } catch {
    return join(base, ...rest);
  }
}

const contains = (outer: string, inner: string) => inner === outer || inner.startsWith(outer.endsWith(sep) ? outer : outer + sep);

/** 同じ場所か、入れ子になっている組 */
export function findOverlaps(roots: RunsRoot[]): [RunsRoot, RunsRoot][] {
  const paths = roots.map((r) => canonical(r.dir));
  return roots.flatMap((a, i) =>
    roots.slice(i + 1).flatMap((b, j): [RunsRoot, RunsRoot][] => {
      const [one, two] = [paths[i]!, paths[i + 1 + j]!];
      return contains(one, two) || contains(two, one) ? [[a, b]] : [];
    }),
  );
}

/** <dir>... を一覧にできない理由。できれば null */
export function checkDirs(dirs: string[]): string | null {
  for (const dir of dirs) {
    try {
      if (!statSync(dir).isDirectory()) return `ディレクトリではありません: ${dir}`;
      readdirSync(dir);
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "ENOENT" ? `ディレクトリがありません: ${dir}` : `ディレクトリを読めません: ${dir}: ${(e as Error).message}`;
    }
  }
  const runs = dirs.filter(isRunDir);
  if (runs.length) {
    return `run 自体は、一覧の場所に指定できません（out/ や stops/ などの記録があります）: ${runs.join("、")}\n` +
      "run を並べたディレクトリ（runsRoot）を指定してください。1 件の詳細は、status.json のある run を 1 つだけ指定すると出ます";
  }
  const overlaps = findOverlaps(dirs.map((dir) => ({ name: dir, dir })));
  if (overlaps.length) return `指定した場所が重なっています。重ならないように指定してください\n${overlaps.map(([a, b]) => `  ${a.dir} と ${b.dir}`).join("\n")}`;
  if (!dirs.some((dir) => findRuns(dir).length)) return `run がありません: ${dirs.join("、")}`;
  return null;
}

interface Found {
  /** 置き場からの相対パス。置き場そのものを読めなければ空 */
  path: string;
  runDir: string | null;
}

/** 隠しディレクトリとシンボリックリンクはたどらず、run の中も探さない */
function findRuns(root: string, path = "", depth = 0): Found[] {
  const dir = join(root, path);
  if (depth > 0 && isRunDir(dir)) return [{ path, runDir: dir }];
  if (depth >= MAX_DEPTH) return [];
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    const { code } = e as NodeJS.ErrnoException;
    return code === "ENOENT" ? [] : [{ path, runDir: null }];
  }
  return entries
    .filter((e) => e.isDirectory() && !e.name.startsWith("."))
    .flatMap((e) => findRuns(root, path ? `${path}/${e.name}` : e.name, depth + 1));
}

/** 今のフェーズを始めた時刻。分からなければ、run を始めた時刻 */
function phaseStartedAt(outputDir: string, { phase, startedAt }: Status): string {
  try {
    const { events } = parseEventsJsonl(readFileSync(join(outputDir, "events.jsonl"), "utf8"));
    const latest = events.slice(events.map((e) => e.type).lastIndexOf("run_started") + 1);
    const started = latest.flatMap((e) => (e.type === "phase_started" ? [e] : [])).at(-1);
    return started && started.phase === phase ? started.ts : startedAt;
  } catch {
    return startedAt;
  }
}

const since = (iso: string, now: number) => duration(now - Date.parse(iso));
const retryable = (s: Status | null) => s?.state === "failed" && s.error?.retryable === true;
const stoppedBy = (kind: StopKind, questions: number) => (kind === "blocked" ? `${KIND.blocked} ${questions} 件` : KIND[kind]);

function running(outputDir: string, status: Status, now: number): State {
  const { phase, loop } = status;
  const name = phase ? PHASE[phase] : "準備";
  const round = loop.current > 0 ? `ループ ${loop.current}/${loop.max}` : "";
  if (!isAlive(status, now)) {
    return row("silent", "⚠️", `応答なし（${[name, round].filter(Boolean).join("、")}）`, `${since(status.heartbeatAt, now)}前から`);
  }
  return row("running", phase ? START_SYMBOL[phase] : "⏳", round ? `${name}（${round}）` : name, `${since(phaseStartedAt(outputDir, status), now)}経過`);
}

/** 未解決の blocked に添える、回答案の状況。分からなければ何も添えない */
function draftNote(runDir: string, { stopId, draft }: StopEntry, now: number): string {
  if (draft) return draft.ok ? "、回答案あり" : "";
  const last = readOrchestratorEvents(runDir)
    .filter((e) => (e.type === "draft_started" || e.type === "draft_written" || e.type === "draft_failed") && e.stopId === stopId)
    .at(-1);
  if (last?.type === "draft_failed") return "、回答案は作れませんでした";
  return last?.type === "draft_started" && now < Date.parse(last.expiresAt) ? "、回答案を作成中" : "";
}

/** 上から順に当てはめる */
function classify(runDir: string, now: number): State {
  const outputDir = join(runDir, "out");
  const hasStatus = existsSync(join(outputDir, "status.json"));
  const status = hasStatus ? readStatus(outputDir) : null;
  if (hasStatus && !status) return unreadable();

  const last = readStops(runDir).at(-1);
  if (last && (!last.stop.ok || (last.closed && !last.closed.ok))) return unreadable();
  const stop = last?.stop.ok ? last.stop.value : null;
  const closed = last?.closed?.ok ? last.closed.value : null;

  if (stop && !closed) {
    const note = stop.kind === "blocked" ? draftNote(runDir, last!, now) : "";
    return row("waiting", "🙋", stoppedBy(stop.kind, stop.blockers.length), `${since(stop.createdAt, now)}前に停止${note}`);
  }
  if (!stop) {
    if (!status) return row("preparing", "⏳", LABEL.preparing);
    const { state } = status;
    if (state !== "running" && state !== "succeeded") {
      const summary = retryable(status) ? RETRYABLE : state === "cancelled" ? "中断" : stoppedBy(state, status.blockers.length);
      return row("waiting", "🙋", summary, `${since(status.finishedAt ?? status.updatedAt, now)}前に停止`);
    }
  }
  // 強制終了では running のまま残る。停止が解決した後に動いていなければ、解決の理由で決める
  const stale = closed !== null && status !== null && Date.parse(status.heartbeatAt) < Date.parse(closed.closedAt);
  if (status?.state === "running" && !stale) return running(outputDir, status, now);
  const ended = closed?.reason === "aborted" || closed?.reason === "issue_closed";
  if (status?.state === "succeeded") return row("done", "🍺", LABEL.done, status.pr?.url ?? "", Date.parse(status.finishedAt ?? status.updatedAt));
  if (ended) return row("ended", "🚫", closed.reason === "aborted" ? "終了（中止）" : "終了（issue が閉じた）", "", Date.parse(closed.closedAt));
  return row("resume", "⏳", LABEL.resume, retryable(status) ? RETRYABLE : "");
}

function readRun({ runDir }: Found, now: number): State {
  if (runDir === null) return unreadable();
  try {
    return classify(runDir, now);
  } catch {
    return unreadable();
  }
}

interface Frame {
  summary: string;
  rows: string[];
  /** 表示を省いた、古い完了と終了の件数 */
  older: number;
  notes: string[];
}

/** 端末の表示に合わせた、おおよその桁数。fitWidth と同じ数え方 */
const widthOf = (text: string) => [...text].reduce((n, c) => n + (c <= "\x7f" ? 1 : 2), 0);
const pad = (text: string, width: number) => text + " ".repeat(Math.max(0, width - widthOf(text)));

function collect(roots: RunsRoot[], { redact, noteEmpty, notes = [] }: ListOptions, now = Date.now()): Frame {
  const clean = (text: string) => redact(plainText(text)).replace(/[\n\t]/g, " ");
  const empty: string[] = [];
  const all: Row[] = roots.flatMap(({ name, dir }) => {
    const found = findRuns(dir);
    if (!found.length) empty.push(clean(`run がありません: ${dir}`));
    const prefix = name.replace(/\/+$/, "");
    return found.map((f) => {
      const state = readRun(f, now);
      const label = name ? [prefix, f.path].filter((p, i) => i === 0 || p !== "").join("/") : f.path;
      return { ...state, name: clean(label || dir), detail: clean(state.detail) };
    });
  });

  const byName = (a: Row, b: Row) => a.name.localeCompare(b.name, "ja", { numeric: true });
  const order = (r: Row) => CATEGORIES.indexOf(r.category);
  const isClosed = (r: Row) => r.category === "done" || r.category === "ended";
  const closed = all.filter(isClosed).sort((a, b) => b.at - a.at || byName(a, b));
  const shown = [...all.filter((r) => !isClosed(r)).sort(byName), ...closed.slice(0, MAX_CLOSED)].sort((a, b) => order(a) - order(b));

  const nameWidth = Math.max(0, ...shown.map((r) => widthOf(r.name)));
  const summaryWidth = Math.max(0, ...shown.filter((r) => r.detail).map((r) => widthOf(r.summary)));
  const counts = CATEGORIES.flatMap((c) => {
    const n = all.filter((r) => r.category === c).length;
    return n ? [`${LABEL[c]} ${n}`] : [];
  });
  return {
    summary: counts.join(" ・ ") || (noteEmpty ? "" : "run はまだありません"),
    rows: shown.map((r) => `${r.symbol} ${pad(r.name, nameWidth)}  ${r.detail ? `${pad(r.summary, summaryWidth)}  ${r.detail}` : r.summary}`),
    older: Math.max(0, closed.length - MAX_CLOSED),
    notes: [...(noteEmpty ? empty : []), ...notes.map(clean)],
  };
}

/** 高さに収まらなければ、下の行から件数にまとめる */
function layout({ summary, rows, older, notes }: Frame, height = Infinity): string[] {
  const head = summary ? [summary, ""] : [];
  const full = [...head, ...rows, ...(older ? [`ほかに完了・終了が ${older} 件あります`] : []), ...notes];
  if (full.length <= height) return full;

  // 注意の行が多くても、run の行を残す
  let kept = notes;
  const room = Math.max(1, Math.floor((height - head.length - 1) / 2));
  if (notes.length > room) kept = [...notes.slice(0, room - 1), `注意があと ${notes.length - room + 1} 件あります`];
  const visible = Math.max(0, height - head.length - 1 - kept.length);
  const hidden = older + Math.max(0, rows.length - visible);
  return [...head, ...rows.slice(0, visible), ...(hidden ? [`ほか ${hidden} 件`] : []), ...kept].slice(0, Math.max(1, height));
}

/** 別の画面に、Ctrl+C まで書き換えながら表示する */
async function followList(roots: RunsRoot[], options: ListOptions): Promise<number> {
  const ac = new AbortController();
  const stop = () => ac.abort();
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const signal of signals) process.on(signal, stop);
  process.stdout.on("error", stop);

  let wake = () => {};
  const resized = () => wake();
  process.stdout.on("resize", resized);
  ac.signal.addEventListener("abort", resized);

  process.stdout.write("\x1b[?1049h\x1b[?25l");
  try {
    while (!ac.signal.aborted) {
      const frame = collect(roots, options);
      const { rows, columns } = process.stdout;
      // 最後の行で改行すると画面が流れるので、1 行空ける
      const lines = layout(frame, rows ? rows - 1 : undefined).map((l) => fitWidth(l, columns));
      process.stdout.write(`\x1b[H${lines.map((l) => `${l}\x1b[K`).join("\n")}\x1b[J`);
      await new Promise<void>((done) => {
        const timer = setTimeout(done, INTERVAL_MS);
        wake = () => {
          clearTimeout(timer);
          done();
        };
      });
    }
  } finally {
    process.stdout.write("\x1b[?25h\x1b[?1049l");
    process.stdout.off("resize", resized);
    for (const signal of signals) process.off(signal, stop);
  }
  return 0;
}

/** 一覧を出して、終了コードを返す。follow を端末でない出力に使うと、理由を例外で返す */
export async function listRuns(roots: RunsRoot[], options: ListOptions): Promise<number> {
  if (!options.follow) {
    console.log(layout(collect(roots, options)).join("\n"));
    return 0;
  }
  if (!isTty()) {
    throw new Error("一覧の --follow は、端末でだけ使えます（出力がパイプやファイルです）。変化を 1 行ずつ受け取るには、snpa watch <runsRoot> を使ってください");
  }
  return followList(roots, options);
}
