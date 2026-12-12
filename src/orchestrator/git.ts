import { execFile } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

/** git CLI の薄いラッパ。作業ブランチの作成・同期・コミット・push だけを担う。 */
export class GitOps {
  constructor(private readonly ident: { userName: string; userEmail: string }) {}

  private async git(cwd: string, args: string[]): Promise<string> {
    const { stdout } = await execFileP(
      "git",
      ["-c", `user.name=${this.ident.userName}`, "-c", `user.email=${this.ident.userEmail}`, ...args],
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

  async commit(workdir: string, message: string, paths: string[]): Promise<string> {
    await this.git(workdir, ["add", "--", ...paths]);
    await this.git(workdir, ["commit", "-m", message]);
    return this.headSha(workdir);
  }

  async push(workdir: string, branch: string): Promise<void> {
    await this.git(workdir, ["push", "origin", branch]);
  }

  async headSha(workdir: string): Promise<string> {
    return this.git(workdir, ["rev-parse", "HEAD"]);
  }
}
