/**
 * run の記録を見張り、人に伝える変化を 1 行ずつ出す（snpa watch）。読むだけで、何も書かない。
 * AI の書いた文（質問や理由）は出さない。この出力は見張る Claude への通知になるので、指示のように読める文を混ぜないため。
 */
import { accessSync, constants, existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { isAlive, plainText, readOrchestratorEvents, readReceipts, readReplies, readStatus, readStops, t } from "@snpa/common";
import { isProjectsDir, projectsDirMessage, type ProjectRoots } from "./projects.js";
import { listRunIds, runDir } from "./orchestrator/state.js";

const USAGE = t(`usage: snpa watch <runsRoot> [--since <ISO 時刻>]
       snpa watch --all [--projects-dir <dir>] [--since <ISO 時刻>]
  run の記録を見張り、停止や完了などの変化を 1 行ずつ出す。読むだけで、何も書かない。Ctrl+C で終わる
  --since <ISO 時刻>  起動時に、この時刻より後に済んだ出来事も知らせる（既定: 起動した時刻）
  --all               snpa start --all の全プロジェクトを見張り、run を <プロジェクト>/issue-<N> で示す
  --projects-dir <dir>  --all のプロジェクトの置き場（既定: ~/.snpa/projects）`, `usage: snpa watch <runsRoot> [--since <ISO time>]
       snpa watch --all [--projects-dir <dir>] [--since <ISO time>]
  Watch the run records and print changes such as stops and completions, one line each. Read only; writes nothing. Quit with Ctrl+C
  --since <ISO time>  Also report events completed after this time at startup (default: the startup time)
  --all               Watch all projects of snpa start --all, and show runs as <project>/issue-<N>
  --projects-dir <dir>  Projects directory for --all (default: ~/.snpa/projects)`);

const INTERVAL_MS = 2_000;
const REPLY_WAIT_MS = 2 * 60_000;

/** [区別するための名前, 文, 起きた時刻]。文が null なら、知らせずに済んだことにする */
type Fact = [key: string, text: string | null, at?: string];

/**
 * 回答案がまだ無い停止の、作成の状況。作れなかった（failed）、往復の上限で作らない（skipped）、それ以外（pending）。
 * proposal_round_limit には stopId が無く、停止を書く前に記録されるので、前の停止の記録より後のものだけを見る
 */
function draftProgress(dir: string, stopId: string): "failed" | "skipped" | "pending" {
  const events = readOrchestratorEvents(dir);
  const draft = events.filter((e) => (e.type === "draft_started" || e.type === "draft_written" || e.type === "draft_failed") && e.stopId === stopId).at(-1);
  if (draft) return draft.type === "draft_failed" ? "failed" : "pending";
  const recorded = events.findIndex((e) => e.type === "stop_recorded" && e.stopId === stopId);
  const before = recorded < 0 ? events : events.slice(0, recorded);
  const since = before.slice(before.map((e) => e.type).lastIndexOf("stop_recorded") + 1);
  return since.some((e) => e.type === "proposal_round_limit") ? "skipped" : "pending";
}

const DRAFT_TEXT = { failed: t("回答案は作れなかった", "could not create draft answers"), skipped: t("回答案なし", "no draft answer"), pending: t("回答案はまだ無い", "no draft answer yet") };

/**
 * 今の記録から分かることを [区別するための名前, 文, 起きた時刻] で返す。
 * 時刻があるものは済んだ出来事で、起動時には --since より後のものだけを知らせる。無いものは今も続いている状態
 */
function* facts(dir: string, seen: Set<string>): Generator<Fact> {
  const stops = readStops(dir);
  const last = stops.at(-1);
  const open = last && !last.closed ? last : null;
  const replies = readReplies(dir);
  const receipts = readReceipts(dir);

  for (const { stopId, closed } of stops) {
    // 回答による解決は、回答の適用として知らせる
    if (closed?.ok && !["resumed", "aborted"].includes(closed.value.reason)) {
      yield [`closed ${stopId} ${closed.value.closedAt}`, t(`停止 ${stopId} は解決済み（${closed.value.reason}）`, `stop ${stopId} is resolved (${closed.value.reason})`), closed.value.closedAt];
    }
  }
  for (const { replyId, receipt } of receipts) {
    if (!receipt.ok) {
      yield [`receipt ${replyId}`, t(`回答 ${replyId} の処理結果を読めない`, `cannot read the processing result of reply ${replyId}`)];
      continue;
    }
    const { result, processedAt } = receipt.value;
    const reply = replies.find((r) => r.replyId === replyId)?.reply;
    const text = result === "rejected" ? t(`回答 ${replyId} は却下`, `reply ${replyId} was rejected`) : t(`回答 ${replyId} を適用${reply?.ok ? `（${reply.value.action}）` : ""}`, `reply ${replyId} was applied${reply?.ok ? ` (${reply.value.action})` : ""}`);
    yield [`receipt ${replyId} ${processedAt}`, text, processedAt];
  }

  if (open && !open.stop.ok) yield [`stop ${open.stopId}`, t(`停止 ${open.stopId} の記録を読めない`, `cannot read the record of stop ${open.stopId}`)];
  if (open?.stop.ok) {
    const { uid, kind, blockers } = open.stop.value;
    const progress = kind === "blocked" && !open.draft ? draftProgress(dir, open.stopId) : null;
    const detail = kind === "blocked" ? t(`、質問 ${blockers.length} 件、${progress ? DRAFT_TEXT[progress] : "回答案あり"}`, `, questions: ${blockers.length}, ${progress ? DRAFT_TEXT[progress] : "draft answers ready"}`) : "";
    const isNew = !seen.has(`${dir} stop ${uid}`);
    yield [`stop ${uid}`, t(`停止 ${open.stopId}（${kind}${detail}）`, `stop ${open.stopId} (${kind}${detail})`)];
    // 停止と同時に見つけた失敗は、上の行で伝わる
    if (progress === "failed") yield [`draft failed ${uid}`, isNew ? null : t(`停止 ${open.stopId} の回答案を作れなかった`, `could not create draft answers for stop ${open.stopId}`)];
    // 停止と同時に見つけた回答案は、上の行で伝わる
    if (open.draft) yield [`draft ${uid}`, isNew ? null : t(`停止 ${open.stopId} の回答案ができた`, `draft answers for stop ${open.stopId} are ready`)];
  }
  const latest = replies.filter((r) => open && (r.stopId === open.stopId || r.stopId === null)).at(-1);
  if (latest?.reply.ok && !receipts.some((r) => r.replyId === latest.replyId) && Date.now() - Date.parse(latest.reply.value.createdAt) > REPLY_WAIT_MS) {
    yield [`waiting ${latest.replyId}`, t(`回答 ${latest.replyId} が 2 分以上処理されていない（snpa start が動いていないか、同時実行数に空きが無い）`, `reply ${latest.replyId} has not been processed for 2 minutes or more (snpa start is not running, or there is no free slot for concurrent runs)`)];
  }

  const status = readStatus(join(dir, "out"));
  if (!status) {
    if (existsSync(join(dir, "out", "status.json"))) yield ["status", t("status.json を読めない", "cannot read status.json")];
  } else if (status.state === "succeeded") {
    const at = status.finishedAt ?? status.updatedAt;
    yield [`done ${at}`, t(`完了 ${status.pr?.url ?? "（PR なし）"}`, `completed ${status.pr?.url ?? "(no PR)"}`), at];
  } else if (status.state === "running" && !open && !isAlive(status)) {
    yield [`stale ${status.heartbeatAt}`, t(`応答なし（最後の応答 ${status.heartbeatAt}。強制終了か、マシンのスリープ）`, `no response (last response ${status.heartbeatAt}; killed, or the machine is asleep)`)];
  }
}

/** 見張る runsRoot。name があるのは --all のプロジェクト */
interface Target {
  name?: string;
  dir: string;
  /** 一度、最後まで読めた。まだなら、--since より前の出来事は知らせない */
  scanned: boolean;
  /** 一度、あった（読めないものを含む）。まだ無いだけの runsRoot を、無くなったと扱わないため */
  existed: boolean;
  lost: Lost | null;
}

type Lost = "gone" | "unreadable";

const LOST = { gone: t("runsRoot が無くなりました", "runsRoot is gone"), unreadable: t("runsRoot を読めません", "cannot read runsRoot") };

/** runsRoot の run の一覧。読めなければ、その理由 */
function scan(runsRoot: string): string[] | Lost {
  try {
    // 一覧だけ読めて中に入れないと、run が無いように見える
    accessSync(runsRoot, constants.R_OK | constants.X_OK);
    return listRunIds(runsRoot);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? "gone" : "unreadable";
  }
}

/** 今読める run の一覧。無くなった、読めない、戻ったは、変わったときに 1 回だけ知らせる */
function follow(target: Target, name: string): string[] | null {
  const say = (text: string) => console.log(plainText(`${name}: ${text}`).replaceAll("\n", " "));
  const found = scan(target.dir);
  if (found === "gone" && !target.existed) return null;
  target.existed = true;
  if (typeof found === "string") {
    if (target.lost !== found) say(t(`${LOST[found]}（残りの見張りは続けます）`, `${LOST[found]} (still watching the rest)`));
    target.lost = found;
    return null;
  }
  if (target.lost) say(t("runsRoot の見張りを再開しました", "resumed watching runsRoot"));
  target.lost = null;
  return found;
}

/** 見張れなくなったら終了コードを返す。使い方と場所の誤りは 1 */
export async function watch(argv: string[], { projectRoots }: { projectRoots?: ProjectRoots } = {}): Promise<number> {
  const fail = (message: string) => {
    console.error(plainText(message));
    return 1;
  };
  let args;
  try {
    args = parseArgs({
      args: argv,
      allowPositionals: true,
      options: { since: { type: "string" }, all: { type: "boolean", default: false }, "projects-dir": { type: "string" }, help: { type: "boolean", short: "h", default: false } },
    });
  } catch (e) {
    return fail(`${(e as Error).message}\n\n${USAGE}`);
  }
  const { values, positionals: [runsRoot, ...extra] } = args;
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  if (values.all && runsRoot !== undefined) return fail(t(`--all は <runsRoot> と一緒に使えません\n\n${USAGE}`, `--all cannot be used with <runsRoot>\n\n${USAGE}`));
  if (!values.all && values["projects-dir"] !== undefined) return fail(t(`--projects-dir は、--all と一緒に指定してください\n\n${USAGE}`, `--projects-dir must be used with --all\n\n${USAGE}`));
  if (!values.all) {
    if (!runsRoot || extra.length) return fail(USAGE);
    if (!existsSync(runsRoot)) return fail(t(`runsRoot がありません: ${runsRoot}`, `There is no runsRoot: ${runsRoot}`));
    if (isProjectsDir(runsRoot)) return fail(projectsDirMessage("watch", runsRoot));
  }
  const startedAt = new Date().toISOString();
  const since = Date.parse(values.since ?? startedAt);
  if (Number.isNaN(since)) return fail(t(`--since は ISO 形式の時刻で指定してください: ${values.since}`, `Specify --since as an ISO format time: ${values.since}`));

  let roots: { name?: string; dir: string }[] = [{ dir: runsRoot! }];
  let notes: string[] = [];
  if (values.all) {
    if (!projectRoots) return fail(USAGE);
    const read = projectRoots(values["projects-dir"]);
    if ("error" in read) return fail(read.error);
    ({ roots, notes } = read);
    // 設定は読み直さないので、動かし続けても何も知らせられない
    if (!roots.length) return fail(t(`${notes.join("\n")}\n見張れるプロジェクトがありません。設定を直してから、動かし直してください`, `${notes.join("\n")}\nThere are no projects that can be watched. Fix the config, then start again`));
  }
  const targets: Target[] = roots.map((root) => ({ ...root, scanned: false, existed: false, lost: null }));

  const seen = new Set<string>();
  console.log(t(`監視開始 ${startedAt}`, `Started watching ${startedAt}`));
  for (const note of notes) console.log(plainText(note));
  for (;;) {
    for (const target of targets) {
      const { name, dir: root } = target;
      let runIds: string[] | null;
      if (name === undefined) {
        if (!existsSync(root)) return fail(t(`runsRoot が無くなりました: ${root}`, `runsRoot is gone: ${root}`));
        runIds = listRunIds(root);
      } else {
        runIds = follow(target, name);
      }
      if (!runIds) continue;
      let completed = true;
      for (const runId of runIds) {
        const dir = runDir(root, runId);
        const label = name === undefined ? runId : `${name}/${runId}`;
        const tell = (...[key, text, at]: Fact) => {
          if (seen.has(`${dir} ${key}`)) return;
          seen.add(`${dir} ${key}`);
          if (text && !(!target.scanned && at && Date.parse(at) < since)) console.log(plainText(`${label}: ${text}`).replaceAll("\n", " "));
        };
        try {
          for (const fact of facts(dir, seen)) tell(...fact);
        } catch (e) {
          // 途中で runsRoot ごと読めなくなったら、run ごとには知らせず、次の見回りでまとめて知らせる
          if (name !== undefined && typeof scan(root) === "string") {
            completed = false;
            break;
          }
          const { code, name: error } = e as NodeJS.ErrnoException;
          tell(`error ${code}`, t(`記録を読めない（${code ?? error}）`, `cannot read the records (${code ?? error})`));
        }
      }
      if (completed) target.scanned = true;
    }
    await sleep(INTERVAL_MS);
  }
}
