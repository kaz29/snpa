/**
 * run の記録を集計する（snpa report）。読むだけで、記録も GitHub も変えない。
 * 改善の材料として人に渡したり公開したりできるよう、案件の文章（指示書、質問、指摘、エラーの文、スタックの名前、置き場所）は出さず、数と種類だけにする。
 */
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { OrchestratorEvent, Phase, RunEvent, plainText, readStops, type Blocker, type StopKind } from "@snpa/common";
import type { z } from "zod";
import { listRunIds, loadState, outDir, runDir, type RunStateFile } from "./orchestrator/state.js";

const USAGE = `usage: snpa report [--json] <runsRoot>
  run の結果、時間、止まった理由などを数える。指示書や質問などの文章は出さない`;

const RESULTS = {
  succeeded: "成功",
  waiting: "人の対応待ち",
  running: "実行中か再試行待ち",
  ended: "成功せずに終了",
  unknown: "不明",
};
type Result = keyof typeof RESULTS;
type Counts<K extends string> = Partial<Record<K, number>>;
type PhaseStats = { count: number; notOk: number; ms: number };

interface Stats {
  /** sandbox を起動した回数 */
  launches: number;
  /** そのうち、人の回答で再開した回数 */
  resumes: number;
  /** 進んだループ。人が仕切り直すと番号は 1 に戻るので、最大の番号を採る */
  loops: number;
  /** notOk は、失敗か中断 */
  phases: Partial<Record<Phase, PhaseStats>>;
  /** 実装した後のテスト。テストだけを書いた直後の失敗は正しい動きなので、含めない */
  testsAfterImpl: { ok: number; failed: number };
  reviews: Counts<"approve" | "changes_requested">;
  stops: Counts<StopKind>;
  blockers: Counts<Blocker["kind"]>;
  errors: Counts<string>;
  /** 止まってから、解決するまでの時間の合計 */
  waitedMs: number;
  /** 読めなかった行とファイルの数 */
  unreadable: number;
}
export type RunReport = { runId: string; result: Result } & Stats;
/** unattended は、一度も止まらずに成功した run の数 */
export type Report = { runs: RunReport[]; total: { runs: number; results: Counts<Result>; unattended: number } & Stats };

const emptyStats = (): Stats => ({
  launches: 0, resumes: 0, loops: 0, phases: {}, testsAfterImpl: { ok: 0, failed: 0 }, reviews: {}, stops: {}, blockers: {}, errors: {}, waitedMs: 0, unreadable: 0,
});
const add = <K extends string>(counts: Counts<K>, key: K, n = 1) => void (counts[key] = (counts[key] ?? 0) + n);
const entries = <K extends string, V>(o: Partial<Record<K, V>>) => Object.entries(o) as [K, V][];
/** 契約の code は自由な文字列なので、決まった形のものだけを出す */
const safeCode = (code: string) => (/^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : "OTHER");

/** 読める行だけを返す。書いている途中や、古い版の行で全体を止めない */
function readEvents<S extends z.ZodType>(path: string, schema: S, stats: Stats): z.infer<S>[] {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") stats.unreadable++;
    return [];
  }
  return text.split("\n").filter(Boolean).flatMap((line) => {
    try {
      return [schema.parse(JSON.parse(line))];
    } catch {
      stats.unreadable++;
      return [];
    }
  });
}

function collectRun(runsRoot: string, runId: string): RunReport {
  const dir = runDir(runsRoot, runId);
  const s = emptyStats();
  let phase: Phase | null = null;
  let last: string | null = null;
  for (const e of readEvents(join(outDir(runsRoot, runId), "events.jsonl"), RunEvent, s)) {
    if (e.type === "run_started") {
      s.launches++;
      phase = last = null;
    } else if (e.type === "phase_started") {
      phase = e.phase;
      s.loops = Math.max(s.loops, e.loop);
    } else if (e.type === "phase_finished") {
      const p = (s.phases[e.phase] ??= { count: 0, notOk: 0, ms: 0 });
      p.count++;
      p.ms += e.durationMs;
      if (!e.ok) p.notOk++;
      phase = null;
    } else if (e.type === "tests_ran" && phase === "prod_impl") s.testsAfterImpl[e.ok ? "ok" : "failed"]++;
    else if (e.type === "review_result") add(s.reviews, e.verdict);
    else if (e.type === "error") add(s.errors, safeCode(e.error.code));
    else if (e.type === "run_finished") last = e.state;
  }
  s.resumes = readEvents(join(dir, "orchestrator-events.jsonl"), OrchestratorEvent, s).filter((e) => e.type === "resumed").length;

  let open = false;
  const stopErrors: Counts<string> = {};
  for (const { stop, closed } of readStops(dir)) {
    open = !closed; // 未解決になりうるのは、最後の停止だけ
    if (closed && !closed.ok) s.unreadable++;
    if (!stop.ok) {
      s.unreadable++;
      continue;
    }
    add(s.stops, stop.value.kind);
    for (const b of stop.value.blockers) add(s.blockers, b.kind);
    if (stop.value.error) add(stopErrors, safeCode(stop.value.error.code));
    if (closed?.ok) s.waitedMs += Math.max(0, Date.parse(closed.value.closedAt) - Date.parse(stop.value.createdAt));
  }
  // sandbox の失敗は events にもある。停止にしか無いのは、起動できなかったときなど
  for (const [code, n] of entries(stopErrors)) if (!s.errors[code]) add(s.errors, code, n);

  let state: RunStateFile | null = null;
  try {
    state = loadState(runsRoot, runId);
  } catch {
    s.unreadable++;
  }
  const result: Result = open ? "waiting" : !state ? "unknown" : state.status === "waiting_human" ? "waiting" : state.status !== "done" ? "running" : last === "succeeded" ? "succeeded" : "ended";
  return { runId, result, ...s };
}

export function collect(runsRoot: string): Report {
  const number = (runId: string) => Number(runId.slice("issue-".length));
  const runs = listRunIds(runsRoot).sort((a, b) => number(a) - number(b)).map((runId) => collectRun(runsRoot, runId));
  const total: Report["total"] = { runs: runs.length, results: {}, unattended: 0, ...emptyStats() };
  for (const r of runs) {
    add(total.results, r.result);
    // 読めない記録があれば、止まらなかったとは言えない
    if (r.result === "succeeded" && !r.unreadable && !entries(r.stops).length) total.unattended++;
    for (const key of ["launches", "resumes", "loops", "waitedMs", "unreadable"] as const) total[key] += r[key];
    for (const key of ["ok", "failed"] as const) total.testsAfterImpl[key] += r.testsAfterImpl[key];
    for (const [name, p] of entries(r.phases)) {
      const t = (total.phases[name] ??= { count: 0, notOk: 0, ms: 0 });
      for (const key of ["count", "notOk", "ms"] as const) t[key] += p[key];
    }
    for (const key of ["reviews", "stops", "blockers", "errors"] as const) for (const [k, n] of entries(r[key] as Counts<string>)) add(total[key] as Counts<string>, k, n);
  }
  return { runs, total };
}

const PHASES: Record<Phase, string> = { spec_analysis: "仕様分析", test_impl: "テスト", prod_impl: "実装", review: "レビュー", finalize: "PR の仕上げ" };
const STOPS: Record<StopKind, string> = { blocked: "質問", loop_exceeded: "ループの上限", failed: "失敗", needs_human: "人の対応が必要" };
const BLOCKERS: Record<Blocker["kind"], string> = { spec_ambiguity: "指示書のあいまいさ", missing_dependency: "依存の不足", missing_info: "情報の不足", other: "その他" };
const REVIEWS = { approve: "承認", changes_requested: "修正の指摘" };

function duration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} 秒`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m} 分` : `${Math.floor(m / 60)} 時間 ${m % 60} 分`;
}
const list = <K extends string>(counts: Counts<K>, names?: Record<K, string>) => entries(counts).map(([k, n]) => `${names?.[k] ?? k} ${n}`).join("、");

/** 数えるものが無い行は出さない */
function lines(s: Stats): string[] {
  const phases = Phase.options.flatMap((name) => {
    const p = s.phases[name];
    return p ? [`${PHASES[name]} ${duration(p.ms)}（${p.count} 回${p.notOk ? `、うち失敗か中断 ${p.notOk}` : ""}）`] : [];
  });
  const { ok, failed } = s.testsAfterImpl;
  const stops = list(s.stops, STOPS);
  return [
    s.launches ? `起動: ${s.launches} 回（回答で再開 ${s.resumes}）、ループ: ${s.loops}` : "",
    phases.length ? `時間: ${phases.join("、")}` : "",
    ok + failed ? `実装後のテスト: 成功 ${ok}、失敗 ${failed}` : "",
    entries(s.reviews).length ? `レビュー: ${list(s.reviews, REVIEWS)}` : "",
    stops ? `停止: ${stops}${s.waitedMs ? `（解決まで計 ${duration(s.waitedMs)}）` : ""}` : "",
    entries(s.blockers).length ? `質問の種類: ${list(s.blockers, BLOCKERS)}` : "",
    entries(s.errors).length ? `エラー: ${list(s.errors)}` : "",
    s.unreadable ? `読めない記録: ${s.unreadable}` : "",
  ].filter(Boolean).map((l) => `  ${l}`);
}

export function format({ runs, total }: Report): string {
  const results = list(total.results, RESULTS);
  return [
    `run ${total.runs} 件${results ? `: ${results}` : ""}`,
    ...(total.runs ? [`  一度も止まらずに成功: ${total.unattended}`] : []),
    ...lines(total),
    ...runs.flatMap((r) => ["", `${r.runId}: ${RESULTS[r.result]}`, ...lines(r)]),
  ].join("\n");
}

/** 終了コードを返す。使い方と場所の誤りは 1 */
export function report(argv: string[]): number {
  const fail = (message: string) => {
    console.error(plainText(message));
    return 1;
  };
  let args;
  try {
    args = parseArgs({ args: argv, allowPositionals: true, options: { json: { type: "boolean", default: false }, help: { type: "boolean", short: "h", default: false } } });
  } catch (e) {
    return fail(`${(e as Error).message}\n\n${USAGE}`);
  }
  const { values, positionals: [runsRoot, ...extra] } = args;
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  if (!runsRoot || extra.length) return fail(USAGE);
  if (!statSync(runsRoot, { throwIfNoEntry: false })?.isDirectory()) return fail(`runsRoot がありません: ${runsRoot}`);
  const result = collect(runsRoot);
  console.log(values.json ? JSON.stringify(result, null, 2) : format(result));
  return 0;
}
