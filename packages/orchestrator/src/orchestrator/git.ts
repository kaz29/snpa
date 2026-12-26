import { execFile } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

/** 1 行 1 コミットで「SHA Reply-Key の値…」を出す git log の書式 */
const REPLY_KEY_FORMAT = "--format=%H %(trailers:key=Reply-Key,valueonly,separator=%x20)";
const parseReplyKeys = (log: string) =>
  log.split("\n").filter(Boolean).map((line) => {
    const [sha, ...keys] = line.trim().split(/\s+/);
    return { sha: sha!, keys };
  });

/** clone の中に仕込まれたコマンド（hooks、fsmonitor）を、ホストの権限で実行しないための設定 */
const SAFE_CONFIG = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];

/** git CLI の薄いラッパ。作業ブランチの作成・同期・コミット・push だけを担う。 */
export class GitOps {
  constructor(private readonly ident: { userName: string; userEmail: string }) {}

  private async git(cwd: string, args: string[]): Promise<string> {
    const { stdout } = await execFileP(
      "git",
      // パスは issue 本文から来る。`*` などを pathspec として展開させない
      ["--literal-pathspecs", ...SAFE_CONFIG, "-c", `user.name=${this.ident.userName}`, "-c", `user.email=${this.ident.userEmail}`, ...args],
      { cwd, maxBuffer: 16 * 1024 * 1024 },
    );
    return stdout.trim();
  }

  private async remoteBranchExists(workdir: string, branch: string): Promise<boolean> {
    const out = await this.git(workdir, ["ls-remote", "--heads", "origin", branch]);
    return out.length > 0;
  }

  /**
   * 作業ディレクトリを用意し、作業ブランチへチェックアウトする。
   * 既にリモートにブランチがあればそれを使い、無ければ base から作って push する。
   * 戻り値は作成時点の base の SHA。
   */
  async prepareWorkspace(opts: { cloneUrl: string; workdir: string; baseBranch: string; branch: string }): Promise<string> {
    if (!existsSync(join(opts.workdir, ".git"))) {
      mkdirSync(dirname(opts.workdir), { recursive: true });
      await execFileP("git", ["clone", opts.cloneUrl, opts.workdir], { maxBuffer: 16 * 1024 * 1024 });
    }
    await this.git(opts.workdir, ["fetch", "origin"]);
    const baseSha = await this.git(opts.workdir, ["rev-parse", `origin/${opts.baseBranch}`]);
    if (await this.remoteBranchExists(opts.workdir, opts.branch)) {
      await this.git(opts.workdir, ["checkout", "-B", opts.branch, `origin/${opts.branch}`]);
    } else {
      await this.git(opts.workdir, ["checkout", "-B", opts.branch, `origin/${opts.baseBranch}`]);
      await this.git(opts.workdir, ["push", "-u", "origin", opts.branch]);
    }
    return baseSha;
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

  async push(workdir: string, branch: string): Promise<void> {
    await this.git(workdir, ["push", "origin", branch]);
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
