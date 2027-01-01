import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

/** 1 行 1 コミットで「SHA Reply-Key の値…」を出す git log の書式 */
const REPLY_KEY_FORMAT = "--format=%H %(trailers:key=Reply-Key,valueonly,separator=%x20)";
const parseReplyKeys = (log: string) =>
  log.split("\n").filter(Boolean).map((line) => {
    const [sha, ...keys] = line.trim().split(/\s+/);
    return { sha: sha!, keys };
  });

/** clone の中に仕込まれたコマンド（hooks、fsmonitor）を、ホストの権限で実行しないための設定 */
const SAFE_CONFIG = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];

/**
 * git 1 回の上限。tick は run を順に処理するので、1 つの git が止まると、すべての run の処理が止まる
 * （docs/orchestrator.md「git の時間の上限」）
 */
export const GIT_TIMEOUT_MS = 10 * 60_000;
/** 点検（--check）は、人が結果を待っているので短くする */
const PROBE_TIMEOUT_MS = 30_000;
/** 停止を記録する前の push。できなくても停止の文で案内できるので、ほかの run を長く待たせない */
export const STOP_PUSH_TIMEOUT_MS = 60_000;
/** 打ち切るとき、git が後始末（作りかけの clone の削除など）をするのを待つ時間。過ぎたら SIGKILL */
const KILL_GRACE_MS = 2_000;
const MAX_OUTPUT = 16 * 1024 * 1024;

/** パスワードなどを聞かれても答える人がいないので、待たずに失敗させる */
const noPromptEnv = (base: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({ ...base, GIT_TERMINAL_PROMPT: "0", SSH_ASKPASS: "false", SSH_ASKPASS_REQUIRE: "force" });

const seconds = (ms: number) => String(Math.round(ms / 100) / 10);

/** 上限までに終わらなかった git */
export class GitTimeoutError extends Error {}

const killGroup = (pid: number | undefined, signal: NodeJS.Signals) => {
  try {
    if (pid !== undefined) process.kill(-pid, signal);
  } catch {
    // グループのプロセスはすべて終了している
  }
};

/** 動いている git。別のプロセスグループなので、端末の Ctrl-C は届かない。このプロセスが終わるときに止める */
const running = new Set<number>();
process.on("exit", () => {
  for (const pid of running) killGroup(pid, "SIGTERM");
});

/**
 * git を動かし、標準出力を返す（raw でなければ、前後の空白を除く）。失敗と時間切れは例外。
 * 別のプロセスグループで動かし、時間切れなら git が起動した ssh や credential helper ごと止める。
 * 端末から切り離されるので、ssh が端末でパスフレーズを聞くこともない。
 */
function runGit(args: string[], opts: { cwd?: string; timeoutMs: number; raw?: boolean; env?: NodeJS.ProcessEnv }): Promise<string> {
  const name = `git ${args.find((a) => /^[a-z][a-z-]*$/.test(a)) ?? ""}`.trim();
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, { cwd: opts.cwd, env: noPromptEnv(opts.env ?? process.env), stdio: ["ignore", "pipe", "pipe"], detached: true });
    const { pid } = child;
    if (pid !== undefined) running.add(pid);
    let out = "";
    let err = "";
    let failure: Error | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    const abort = (e: Error) => {
      if (failure) return;
      failure = e;
      killGroup(pid, "SIGTERM");
      killTimer = setTimeout(() => killGroup(pid, "SIGKILL"), KILL_GRACE_MS);
    };
    const timer = setTimeout(() => abort(new GitTimeoutError(`${name} が ${seconds(opts.timeoutMs)} 秒以内に終わりませんでした`)), opts.timeoutMs);
    const collect = (add: (s: string) => number) => (s: string) => {
      if (add(s) > MAX_OUTPUT) abort(new Error(`${name} の出力が大きすぎます`));
    };
    child.stdout.setEncoding("utf8").on("data", collect((s) => (out += s).length));
    child.stderr.setEncoding("utf8").on("data", collect((s) => (err += s).length));
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    // 打ち切ったときは、git の終了だけを待つ。出力のパイプは、止めそこねた孫プロセスが持ち続けることがある
    child.on("exit", () => {
      clearTimeout(timer);
      if (pid !== undefined) running.delete(pid);
      if (!failure) return;
      clearTimeout(killTimer);
      killGroup(pid, "SIGKILL");
      reject(failure);
    });
    child.on("close", (code, signal) => {
      if (failure) return;
      if (code === 0) return resolve(opts.raw ? out : out.trim());
      reject(new Error(`${name} に失敗しました（${signal ?? `終了コード ${code}`}）: ${err.trim()}`));
    });
  });
}

/** git CLI の薄いラッパ。作業ブランチの作成・同期・コミット・push だけを担う。 */
export class GitOps {
  private readonly timeoutMs: number;
  private readonly env?: NodeJS.ProcessEnv;

  /** env は、git（と credential helper）に渡す環境変数。省略すれば process.env */
  constructor(private readonly ident: { userName: string; userEmail: string }, opts: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {}) {
    this.env = opts.env;
    this.timeoutMs = opts.timeoutMs ?? GIT_TIMEOUT_MS;
  }

  private git(cwd: string, args: string[], timeoutMs = this.timeoutMs, raw = false): Promise<string> {
    return runGit(
      // パスは issue 本文から来る。`*` などを pathspec として展開させない
      ["--literal-pathspecs", ...SAFE_CONFIG, "-c", `user.name=${this.ident.userName}`, "-c", `user.email=${this.ident.userEmail}`, ...args],
      { cwd, timeoutMs, raw, env: this.env },
    );
  }

  private async remoteBranchExists(workdir: string, branch: string): Promise<boolean> {
    const out = await this.git(workdir, ["ls-remote", "--heads", "origin", branch]);
    return out.length > 0;
  }

  /**
   * 点検（--check）の git。gitDir は initProbe で作った一時リポジトリで、includeIf "gitdir:..." の設定はこの場所で決まる。
   * url が相対パスでも clone と同じ場所を指すよう、cwd は変えない
   */
  private probe(gitDir: string, ...args: string[]): Promise<string> {
    return this.git(process.cwd(), ["--git-dir", gitDir, ...args], PROBE_TIMEOUT_MS);
  }

  /** 点検に使う一時リポジトリを、空のディレクトリ gitDir に作る。消すのは呼び出し側 */
  async initProbe(gitDir: string): Promise<void> {
    await this.probe(gitDir, "init", "-q", "--bare");
  }

  /** clone せずに、リモートにブランチがあるか調べる。リモートを読めなければ例外。 */
  async remoteHasBranch(gitDir: string, url: string, branch: string): Promise<boolean> {
    return (await this.probe(gitDir, "ls-remote", "--heads", "--", url, `refs/heads/${branch}`)).length > 0;
  }

  /** origin の既定のブランチ（HEAD が指すブランチ）。HEAD がブランチを指していなければ undefined。問い合わせられなければ例外 */
  async remoteDefaultBranch(cwd: string): Promise<string | undefined> {
    const out = await this.git(cwd, ["ls-remote", "--symref", "origin", "HEAD"], PROBE_TIMEOUT_MS);
    return /^ref: refs\/heads\/(.+)\tHEAD$/m.exec(out)?.[1];
  }

  /** 新しいブランチを push できるか、--dry-run で試す（リモートは変わらない）。できなければ例外。 */
  async tryPush(gitDir: string, url: string): Promise<void> {
    const tree = await this.probe(gitDir, "hash-object", "-t", "tree", "-w", "/dev/null");
    const commit = await this.probe(gitDir, "commit-tree", "-m", "check", tree);
    await this.probe(gitDir, "push", "--dry-run", "--", url, `${commit}:refs/heads/snpa-check-${randomUUID()}`);
  }

  /**
   * 作業ディレクトリを用意し、作業ブランチへチェックアウトする。
   * 既にリモートにブランチがあればそれを使い、無ければ base から作って push する。
   * 前の実行の書きかけ（未コミットの変更と、追跡していないファイル）は捨てる。捨てきれなければ warn で知らせて続ける。
   * 戻り値は作成時点の base の SHA。
   */
  async prepareWorkspace(opts: { cloneUrl: string; workdir: string; baseBranch: string; branch: string; warn?: (message: string) => void }): Promise<string> {
    const cloned = existsSync(join(opts.workdir, ".git"));
    if (!cloned) {
      mkdirSync(dirname(opts.workdir), { recursive: true });
      const fresh = !existsSync(opts.workdir);
      try {
        await runGit(["clone", "--", opts.cloneUrl, opts.workdir], { timeoutMs: this.timeoutMs, env: this.env });
      } catch (e) {
        // 作りかけが残ると、次は clone を省いて、壊れた clone で進んでしまう
        if (fresh) rmSync(opts.workdir, { recursive: true, force: true });
        throw e;
      }
    }
    await this.git(opts.workdir, ["fetch", "origin"]);
    if (cloned) await this.discardLeftovers(opts.workdir, opts.warn);
    const baseSha = await this.git(opts.workdir, ["rev-parse", `origin/${opts.baseBranch}`]);
    if (await this.remoteBranchExists(opts.workdir, opts.branch)) {
      await this.git(opts.workdir, ["checkout", "-B", opts.branch, `origin/${opts.branch}`]);
    } else {
      await this.git(opts.workdir, ["checkout", "-B", opts.branch, `origin/${opts.baseBranch}`]);
      await this.git(opts.workdir, ["push", "-u", "origin", opts.branch]);
    }
    return baseSha;
  }

  /** 書きかけが残っていると checkout が失敗する。秘密情報を含みうるので、stash にも git の中にも残さない。 */
  private async discardLeftovers(workdir: string, warn: (message: string) => void = () => {}): Promise<void> {
    const attempt = (args: string[]) =>
      this.git(workdir, args).then(() => null, (e: Error) => {
        if (e instanceof GitTimeoutError) throw e;
        return e.message;
      });
    let failed: string | null = null;
    // .gitignore を捨てると、無視されていたファイルが現れることがあるので、2 回まで行う
    for (let i = 0; i < 2; i++) {
      await this.git(workdir, ["reset", "-q", "--hard"]);
      // -ff は、中に作られた別のリポジトリも消す。権限などで消せないものがあっても、切り替えられるかは checkout が決める
      failed = await attempt(["clean", "-qffd"]);
      if (!(await this.git(workdir, ["status", "--porcelain", "--untracked-files=normal"]))) break;
    }
    if (failed) warn(`書きかけの一部を消せませんでした: ${failed}`);
    // sandbox は、テストの前に変更をステージする。その内容は、reset しても git の中に残る
    const unpruned = await attempt(["prune", "--expire=now"]);
    if (unpruned) warn(`捨てた書きかけの内容が git の中に残っていることがあります。${workdir} で git gc --prune=now を実行してください: ${unpruned}`);
  }

  /** 人が push した変更を取り込む（fast-forward のみ。force は使わない）。 */
  async syncBranch(workdir: string, branch: string): Promise<void> {
    await this.git(workdir, ["fetch", "origin"]);
    if (await this.remoteBranchExists(workdir, branch)) {
      await this.git(workdir, ["checkout", branch]);
      await this.git(workdir, ["merge", "--ff-only", `origin/${branch}`]);
    }
  }

  /** paths だけをコミットする（sandbox が残したステージ済みの変更は含めない）。 */
  async commit(workdir: string, message: string, paths: string[]): Promise<string> {
    await this.git(workdir, ["add", "--", ...paths]);
    await this.git(workdir, ["commit", "-m", message, "--", ...paths]);
    return this.headSha(workdir);
  }

  /** HEAD にあるファイルの内容。無ければ null */
  async readFile(workdir: string, path: string): Promise<string | null> {
    if (!(await this.git(workdir, ["ls-tree", "HEAD", "--", path]))) return null;
    return this.git(workdir, ["cat-file", "blob", `HEAD:${path}`], undefined, true);
  }

  async push(workdir: string, branch: string, timeoutMs?: number): Promise<void> {
    await this.git(workdir, ["push", "origin", branch], timeoutMs);
  }

  async headSha(workdir: string): Promise<string> {
    return this.git(workdir, ["rev-parse", "HEAD"]);
  }

  /** `Reply-Key: <key>` の trailer を持つコミットを ref から探す。無ければ null。 */
  async findReplyCommit(workdir: string, key: string, ref = "HEAD"): Promise<string | null> {
    // --grep は前方一致も拾うので、trailer の値で確かめる
    const log = await this.git(workdir, ["log", "--fixed-strings", `--grep=Reply-Key: ${key}`, REPLY_KEY_FORMAT, ref]);
    return parseReplyKeys(log).find((c) => c.keys.includes(key))?.sha ?? null;
  }

  /** findReplyCommit を、リモートの作業ブランチの最新の内容に対して行う。リモートを確認できなければ例外。 */
  async findRemoteReplyCommit(workdir: string, branch: string, key: string): Promise<string | null> {
    await this.git(workdir, ["fetch", "origin"]);
    if (!(await this.remoteBranchExists(workdir, branch))) return null;
    return this.findReplyCommit(workdir, key, `origin/${branch}`);
  }

  /** 取得済みのリモートと作業ブランチが分岐していて、fast-forward で取り込めないか。 */
  async isDiverged(workdir: string, branch: string): Promise<boolean> {
    const counts = await this.git(workdir, ["rev-list", "--left-right", "--count", `${branch}...origin/${branch}`]);
    return counts.split(/\s+/).every((n) => Number(n) > 0);
  }

  /**
   * 回答の反映の途中で残ったものを捨てる。対象は、この停止の `Reply-Key` を持つ未 push のコミットと、
   * path の未コミットの変更だけ。sandbox が残した他のコミットや変更には触れない。
   */
  async discardReplyLeftovers(workdir: string, branch: string, stopUid: string, path: string): Promise<void> {
    await this.git(workdir, ["fetch", "origin"]); // push の直後に落ちたものを「未 push」と誤らないため
    await this.git(workdir, ["checkout", branch]);
    const unpushed = async () => parseReplyKeys(await this.git(workdir, ["log", REPLY_KEY_FORMAT, `origin/${branch}..HEAD`]));
    const ours = (c?: { keys: string[] }) => c?.keys.some((k) => k.startsWith(`${stopUid}/`)) ?? false;
    let commits = await unpushed();
    while (ours(commits[0])) {
      await this.git(workdir, ["reset", "--soft", "HEAD~1"]);
      commits = await unpushed();
    }
    if (commits.some(ours)) throw new Error("未 push の反映コミットの上に別のコミットがあるため、取り除けません");

    await this.git(workdir, ["reset", "-q", "--", path]);
    const tracked = await this.git(workdir, ["ls-tree", "--name-only", "HEAD", "--", path]);
    if (tracked) await this.git(workdir, ["checkout", "HEAD", "--", path]);
    else await this.git(workdir, ["clean", "-fq", "--", path]);
  }
}
