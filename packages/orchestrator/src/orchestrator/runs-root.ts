import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { plainText, t } from "@snpa/common";
import { z } from "zod";
import type { Config } from "./config.js";
import { listRunIds, outDir } from "./state.js";

/*
 * 1 つの runsRoot を使うのは、1 つの `snpa start` と 1 つのリポジトリだけにする（docs/orchestrator.md「runsRoot の占有と持ち主」）。
 * どちらも runsRoot の中のファイルで見分けるので、相対パスやシンボリックリンクで書き方が違っても同じものになる。
 */

/** 別の `snpa start` や別のリポジトリが使っていて、起動できない。message は利用者にそのまま見せる */
export class RunsRootError extends Error {}

const FIX = t("設定ごとに runsRoot を分けてください", "use a separate runsRoot for each config");

/** 読めるまで中身がそろわないことが無く、電源断の後に空のファイルが残らないように書く */
function writeAtomic(runsRoot: string, name: string, value: unknown): void {
  const tmp = join(runsRoot, `.tmp-${randomUUID()}`);
  const fd = openSync(tmp, "wx");
  try {
    try {
      writeFileSync(fd, JSON.stringify(value, null, 2));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, join(runsRoot, name));
  } catch (e) {
    rmSync(tmp, { force: true }); // 書きかけを残さない
    throw e;
  }
}

/** ファイルが無ければ null。ほかの理由で読めなければ例外 */
function readIfExists(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/* ---- 動いている snpa start ---- */

const LOCK = /^\.snpa-start-[0-9a-f-]+\.json$/;
const Lock = z.object({ pid: z.number().int().positive(), process: z.string().min(1) });

function exists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true; // 別のユーザーのプロセス
    throw e;
  }
}

/**
 * PID は使い回されるので、起動した時刻と合わせてプロセスを見分ける。
 * そのプロセスが無ければ null。あるのに確かめられなければ例外。
 */
function identityOf(pid: number): string | null {
  if (!exists(pid)) return null;
  try {
    let state: string;
    let started: string;
    if (existsSync("/proc/self/stat")) {
      // 2 番目の項目（コマンド名）は空白や括弧を含むので、最後の ")" より後を読む
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      state = fields[0]!;
      // 起動した時刻は OS の起動からの経過なので、OS の起動ごとの ID を添える
      started = `${readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()} ${fields[19]}`;
    } else {
      // 表示が呼び出し側の言語や時間帯で変わらないようにする
      // PATH に ps が無くても動くように、決まった場所を先に使う
      const out = execFileSync(existsSync("/bin/ps") ? "/bin/ps" : "ps", ["-o", "state=,lstart=", "-p", String(pid)], {
        encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
      }).trim();
      state = out[0]!;
      started = out.replace(/^\S+\s+/, "");
    }
    return /^[ZXx]/.test(state) ? null : started; // 終了して回収を待つだけのものは、動いていない
  } catch (e) {
    if (!exists(pid)) return null; // 調べている間に終わった
    throw e;
  }
}

/** runsRoot を使っている、動いている `snpa start` の PID。確かめられない記録があれば例外。removeStale なら、終わったものの記録を消す */
function runningPids(runsRoot: string, { own, removeStale = false }: { own?: string; removeStale?: boolean } = {}): number[] {
  if (!existsSync(runsRoot)) return [];
  const pids: number[] = [];
  for (const name of readdirSync(runsRoot)) {
    if (!LOCK.test(name) || name === own) continue;
    const path = join(runsRoot, name);
    const text = readIfExists(path);
    if (text === null) continue;
    const lock = Lock.safeParse(parseJson(text));
    // 丸ごと書いてから名前を付けるので、強制終了では壊れない。持ち主が動いているかもしれないので、消さずに人に任せる
    if (!lock.success) {
      throw new Error(
        t(`占有の記録が壊れているか、知らない形です: ${path}\n同じ runsRoot を使う snpa start が動いていないことを確かめてから、このファイルを消してください`, `The lock record is broken or in an unknown format: ${path}\nMake sure no snpa start using the same runsRoot is running, then delete this file`),
      );
    }
    if (identityOf(lock.data.pid) === lock.data.process) pids.push(lock.data.pid);
    else if (removeStale) rmSync(path, { force: true });
  }
  return pids;
}

const runningMessage = (runsRoot: string, pids: number[]) =>
  t(`同じ runsRoot を使う snpa start が動いています（PID ${pids.join(", ")}）: ${runsRoot}`, `A snpa start using the same runsRoot is running (PID ${pids.join(", ")}): ${runsRoot}`);
const unverifiable = (runsRoot: string, e: unknown) =>
  t(`同じ runsRoot を使う snpa start が動いているかを確かめられません: ${runsRoot}: ${(e as Error).message}`, `Cannot tell whether a snpa start using the same runsRoot is running: ${runsRoot}: ${(e as Error).message}`);

/**
 * runsRoot を占有し、手放す関数を返す。占有できなければ RunsRootError。
 * 自分の記録を書いてから他を調べるので、同時に起動しても両方は通らない（両方が止まることはある）。
 */
export function lockRunsRoot(runsRoot: string): () => void {
  const own = `.snpa-start-${randomUUID()}.json`;
  const release = () => rmSync(join(runsRoot, own), { force: true });
  const cannotWrite = (e: unknown) =>
    new RunsRootError(t(`runsRoot に書き込めません。場所と権限を確かめてください: ${runsRoot}: ${(e as Error).message}`, `Cannot write to runsRoot. Check the location and its permissions: ${runsRoot}: ${(e as Error).message}`));
  const cannotVerify = (e: unknown) => new RunsRootError(t(`${unverifiable(runsRoot, e)}\n確かめられないので、起動しません`, `${unverifiable(runsRoot, e)}\nNot starting, because this cannot be confirmed`));

  try {
    mkdirSync(runsRoot, { recursive: true });
  } catch (e) {
    throw cannotWrite(e);
  }
  let identity: string;
  try {
    const found = identityOf(process.pid);
    if (found === null) throw new Error(t("自分のプロセスの情報を読めません", "Cannot read information about its own process"));
    identity = found;
  } catch (e) {
    throw cannotVerify(e);
  }
  try {
    writeAtomic(runsRoot, own, { pid: process.pid, process: identity });
  } catch (e) {
    throw cannotWrite(e);
  }
  let others: number[];
  try {
    others = runningPids(runsRoot, { own, removeStale: true });
  } catch (e) {
    release();
    throw cannotVerify(e);
  }
  if (others.length) {
    release();
    throw new RunsRootError(t(`${runningMessage(runsRoot, others)}\nその snpa start を止めるか、${FIX}`, `${runningMessage(runsRoot, others)}\nStop that snpa start, or ${FIX}`));
  }
  return release;
}

/** 点検用。何も書かず、消さずに、注意の文を返す。動いていなければ null */
export function runningNote(runsRoot: string): string | null {
  try {
    const pids = runningPids(runsRoot);
    return pids.length
      ? t(`${runningMessage(runsRoot, pids)}\nこの設定で動いているものでなければ、${FIX}`, `${runningMessage(runsRoot, pids)}\nIf it is not the one running with this config, ${FIX}`)
      : null;
  } catch (e) {
    return unverifiable(runsRoot, e);
  }
}

/* ---- 持ち主のリポジトリ ---- */

/** 人が書き換えることがある（リポジトリの名前変更や移管） */
const OWNER_FILE = "snpa-owner.json";
const Owner = z.object({ apiBase: z.string().min(1), owner: z.string().min(1), name: z.string().min(1) });

/** 過去の run の request.json から分かるリポジトリ。以前の記録には apiBase が無いことがある */
const PastRun = z.object({
  github: z.object({ owner: z.string().min(1), repo: z.string().min(1), apiBase: z.string().min(1).optional() }),
});

interface Repo {
  owner: string;
  name: string;
  apiBase?: string;
}

/** 同じ API を指すかを比べるための apiBase */
export const normalizeBase = (url: string) => url.replace(/\/+$/, "").toLowerCase();
const sameRepo = (a: Repo, b: Repo) =>
  a.owner.toLowerCase() === b.owner.toLowerCase() &&
  a.name.toLowerCase() === b.name.toLowerCase() &&
  (a.apiBase === undefined || b.apiBase === undefined || normalizeBase(a.apiBase) === normalizeBase(b.apiBase));
const label = ({ owner, name, apiBase }: Repo) => plainText(`${owner}/${name}${apiBase === undefined ? "" : t(`（apiBase: ${apiBase}）`, ` (apiBase: ${apiBase})`)}`);

const ownerRecord = ({ apiBase, owner, name }: Config["repo"]) => JSON.stringify({ apiBase, owner, name });

/** 持ち主の記録。無ければ null、読めなければ RunsRootError */
function readOwner(path: string): Repo | null {
  const broken = (why: string) =>
    new RunsRootError(
      t(`runsRoot の持ち主の記録を読めません: ${path}: ${why}\n{"apiBase": "...", "owner": "...", "name": "..."} の形に直してください`, `Cannot read the owner record of runsRoot: ${path}: ${why}\nFix it to the form {"apiBase": "...", "owner": "...", "name": "..."}`),
    );
  let text: string | null;
  try {
    text = readIfExists(path);
  } catch (e) {
    throw broken((e as Error).message);
  }
  if (text === null) return null;
  const r = Owner.safeParse(parseJson(text));
  if (!r.success) throw broken(t("JSON として壊れているか、項目が足りません", "broken as JSON, or fields are missing"));
  return r.data;
}

/** 残っている run の記録から分かるリポジトリ（重複なし） */
function pastRepos(runsRoot: string): Repo[] {
  const found = new Map<string, Repo>();
  for (const runId of listRunIds(runsRoot)) {
    const text = readIfExists(join(outDir(runsRoot, runId), "request.json"));
    const r = PastRun.safeParse(text === null ? undefined : parseJson(text));
    if (!r.success) continue; // どのリポジトリか分からない run は、今の設定のものとみなす
    const { owner, repo: name, apiBase } = r.data.github;
    const repo = { owner, name, apiBase };
    found.set(label(repo).toLowerCase(), repo);
  }
  return [...found.values()];
}

/**
 * runsRoot が別のリポジトリのものでないことを確かめる。違えば RunsRootError。何も書かない。
 * 持ち主の記録があれば true。
 */
export function checkOwner({ runsRoot, repo }: Config): boolean {
  const path = join(runsRoot, OWNER_FILE);
  const owner = readOwner(path);
  if (owner) {
    if (sameRepo(owner, repo)) return true;
    throw new RunsRootError(
      [
        t(`runsRoot は別のリポジトリ ${label(owner)} の記録に使われています: ${runsRoot}`, `runsRoot is used for the records of another repository ${label(owner)}: ${runsRoot}`),
        t(`今の設定は ${label(repo)} です。${FIX}`, `The current config is ${label(repo)}. To continue, ${FIX}`),
        t(`リポジトリの名前変更や移管なら、snpa start を止めた状態で、持ち主の記録 ${path} の apiBase / owner / name を今の値に書き換えてください`, `If the repository was renamed or transferred, stop snpa start and rewrite apiBase / owner / name in the owner record ${path} to the current values`),
      ].join("\n"),
    );
  }
  let repos: Repo[];
  try {
    repos = pastRepos(runsRoot);
  } catch (e) {
    throw new RunsRootError(t(`runsRoot の run の記録を読めないので、持ち主を確かめられません: ${runsRoot}: ${(e as Error).message}`, `Cannot read the run records in runsRoot, so the owner cannot be confirmed: ${runsRoot}: ${(e as Error).message}`));
  }
  if (repos.some((r) => !sameRepo(r, repo))) {
    throw new RunsRootError(
      [
        t(`runsRoot に別のリポジトリの run の記録があります: ${runsRoot}`, `runsRoot has run records of another repository: ${runsRoot}`),
        t(`見つかったリポジトリ: ${repos.map(label).join("、")}。今の設定は ${label(repo)} です`, `Repositories found: ${repos.map(label).join(", ")}. The current config is ${label(repo)}`),
        t(`設定ごとに runsRoot を分けて、新しい runsRoot を使ってください。残っている記録は移動も削除もしていません`, `Use a separate runsRoot for each config, and use a new runsRoot. The remaining records were neither moved nor deleted`),
        // 名前変更と、別のリポジトリの混在は見分けられないので、人に確かめてもらう
        t(`リポジトリの名前変更や移管の後で、見つかったものがすべて今のリポジトリか、その以前の名前なら、snpa start を止めた状態で、持ち主の記録 ${path} を次の内容で作ると、この runsRoot を使い続けられます`, `If the repository was renamed or transferred and everything found is the current repository or its former name, you can keep using this runsRoot by stopping snpa start and creating the owner record ${path} with the following contents`),
        ownerRecord(repo),
      ].join("\n"),
    );
  }
  return false;
}

/** 持ち主を確かめ、記録が無ければ書き残す。runsRoot を占有してから呼ぶ */
export function claimOwner(config: Config): void {
  if (checkOwner(config)) return;
  const { runsRoot, repo } = config;
  try {
    writeAtomic(runsRoot, OWNER_FILE, { apiBase: repo.apiBase, owner: repo.owner, name: repo.name });
  } catch (e) {
    throw new RunsRootError(t(`runsRoot に持ち主の記録を書けません: ${runsRoot}: ${(e as Error).message}`, `Cannot write the owner record in runsRoot: ${runsRoot}: ${(e as Error).message}`));
  }
}
