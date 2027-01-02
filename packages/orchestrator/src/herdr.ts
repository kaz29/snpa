/**
 * herdr（端末マルチプレクサ）のペインで動いているときに、全 run をまとめた状態を伝える（docs/orchestrator.md「herdr への状態の報告」）。
 * 表示を助けるだけなので、失敗しても例外を出さない。
 */
import { t } from "@snpa/common";
import { spawn } from "node:child_process";
import type { Logger } from "./orchestrator/ports.js";
import { listRunIds, loadState } from "./orchestrator/state.js";
import { openRunIds } from "./reply.js";

/** 状態の変化を調べる間隔。回答案の作成などで tick が長引いても伝えられるよう、tick とは別に調べる */
const POLL_MS = 1_000;
/** コマンドを待つ上限。終了を長く待たせない */
const TIMEOUT_MS = 3_000;

export interface HerdrPane {
  bin: string;
  paneId: string;
  /** コマンドに渡す環境変数 */
  env: NodeJS.ProcessEnv;
}

/** コマンドに渡してよい環境変数。認証情報は名前がさまざまなので、除くのではなく、要るものだけを選ぶ */
const PASSED = /^(HERDR_.*|XDG_.*|LC_.*|LANG|PATH|HOME|USER|LOGNAME|SHELL|TERM|TMPDIR)$/;

/**
 * env から HERDR_ で始まる変数を取り除き、報告先を返す。herdr のペインの中でなければ null。
 * 取り除くのは、この後に起動する sandbox や proposer の中の claude などが、同じペインに別の状態を伝えないようにするため。
 */
export function takeHerdrPane(env: NodeJS.ProcessEnv): HerdrPane | null {
  const passed = Object.fromEntries(Object.entries(env).filter(([name]) => PASSED.test(name)));
  for (const name of Object.keys(env)) if (name.startsWith("HERDR_")) delete env[name];
  const { HERDR_ENV, HERDR_BIN_PATH: bin, HERDR_PANE_ID: paneId } = passed;
  return HERDR_ENV === "1" && bin && paneId ? { bin, paneId, env: passed } : null;
}

interface Summary {
  state: "blocked" | "working" | "idle";
  message?: string;
}

/** 状態を集める runsRoot。project があれば（`--all`）、`<project>/<runId>` の形で伝える */
export interface HerdrRoot {
  runsRoot: string;
  project?: string;
}

interface RunRef {
  project?: string;
  runId: string;
}

const issueNumber = (runId: string) => Number(runId.slice("issue-".length));
const byName = (a: RunRef, b: RunRef) => (a.project ?? "").localeCompare(b.project ?? "") || issueNumber(a.runId) - issueNumber(b.runId);
const describe = (label: string, runs: RunRef[]) => {
  const names = [...runs].sort(byName).map(({ project, runId }) => (project === undefined ? runId : `${project}/${runId}`)).join(", ");
  return t(`${label} ${runs.length} 件: ${names}`, `${label} (${runs.length}): ${names}`);
};

function isActive(runsRoot: string, runId: string): boolean {
  try {
    const status = loadState(runsRoot, runId)?.status;
    return status === "running" || status === "retry_wait";
  } catch {
    return false; // 読めない state は、次の tick で停止になる
  }
}

interface RootRuns {
  waiting: RunRef[];
  active: RunRef[];
}

function readRoot({ runsRoot, project }: HerdrRoot): RootRuns {
  const ref = (runId: string) => ({ project, runId });
  return {
    waiting: openRunIds(runsRoot).map(ref),
    active: listRunIds(runsRoot).filter((id) => isActive(runsRoot, id)).map(ref),
  };
}

/**
 * 読めない runsRoot は、onError に渡して、前回読めた内容（last）を使う。
 * 一度も読めていない runsRoot があって、回答待ちも実行中も無ければ、idle とは決められないので null。
 */
function summarize(roots: HerdrRoot[], last: Map<string, RootRuns>, onError: (error: Error, root: HerdrRoot) => void): Summary | null {
  const waiting: RunRef[] = [];
  const active: RunRef[] = [];
  let unknown = false;
  for (const root of roots) {
    try {
      last.set(root.runsRoot, readRoot(root));
    } catch (e) {
      onError(e as Error, root);
    }
    const runs = last.get(root.runsRoot);
    if (!runs) unknown = true;
    waiting.push(...(runs?.waiting ?? []));
    active.push(...(runs?.active ?? []));
  }
  if (waiting.length) return { state: "blocked", message: describe(t("回答待ち", "Waiting for reply"), waiting) };
  if (active.length) return { state: "working", message: describe(t("実行中", "Running"), active) };
  return unknown ? null : { state: "idle" };
}

/** コマンドを 1 回呼ぶ。失敗したら理由を、成功なら null を返す */
function run({ bin, env }: HerdrPane, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    const failed = (e: Error) => resolve((e as NodeJS.ErrnoException).code ?? e.message);
    try {
      // 出力は読まない。コマンドが残した子プロセスにパイプを握られて、待ち続けることがないように
      const child = spawn(bin, args, { env, stdio: "ignore" });
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolve(`timeout (${TIMEOUT_MS}ms)`);
      }, TIMEOUT_MS);
      child.on("error", (e) => {
        clearTimeout(timer);
        failed(e);
      });
      child.on("exit", (code, signal) => {
        clearTimeout(timer);
        resolve(code === 0 ? null : `exit ${code ?? signal}`);
      });
    } catch (e) {
      failed(e as Error);
    }
  });
}

/**
 * 今の状態を伝え、その後は変わるたびに伝える。前回の run の引き継ぎ（recover）の後に呼ぶ。
 * 戻り値は、調べるのをやめて、伝えた状態を取り消す関数。
 */
export function reportToHerdr(pane: HerdrPane, roots: () => HerdrRoot[], log: Logger): () => Promise<void> {
  let seq = 0;
  let sent: string | undefined;
  let warned: string | undefined;
  let inFlight: Promise<void> | undefined;
  /** runsRoot → 出した読み取りの失敗。同じ失敗を繰り返し出さない */
  const unreadable = new Map<string, string>();
  const last = new Map<string, RootRuns>();

  const call = async (command: string, flags: string[]) => {
    seq = Math.max(Date.now(), seq + 1); // 時刻を使うので、再起動をまたいでも増える
    const error = await run(pane, ["pane", command, pane.paneId, "--source", "snpa", "--agent", "snpa", ...flags, "--seq", String(seq)]);
    if (error && error !== warned) log("warn", "failed to report state to herdr", { error });
    warned = error ?? undefined;
  };

  const report = () => {
    if (inFlight) return; // 順番が入れ替わらないよう、1 つずつ呼ぶ
    const failed = new Set<string>();
    const summary = summarize(roots(), last, ({ message: error }, { runsRoot, project }) => {
      failed.add(runsRoot);
      if (unreadable.get(runsRoot) !== error) log("warn", "failed to summarize runs for herdr", { project, error });
      unreadable.set(runsRoot, error);
    });
    for (const runsRoot of unreadable.keys()) if (!failed.has(runsRoot)) unreadable.delete(runsRoot);
    if (!summary) return;
    const { state, message } = summary;
    const key = `${state} ${message ?? ""}`;
    if (key === sent) return;
    sent = key;
    inFlight = call("report-agent", ["--state", state, ...(message ? ["--message", message] : [])]).finally(() => (inFlight = undefined));
  };

  report();
  const timer = setInterval(report, POLL_MS);
  return async () => {
    clearInterval(timer);
    await inFlight;
    if (sent !== undefined) await call("release-agent", []);
  };
}
