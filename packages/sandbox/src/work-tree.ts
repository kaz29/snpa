import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { t, TOKEN_IN_COMMIT, type RunRequest } from "@snpa/common";
import { RunFailure } from "./flow.js";

/* ホスト側で行う git の操作（docs/impl-loop.md「ホスト側のコミット」）。作業ツリーの中身は、コンテナ内の AI が書き換えられる。 */

/** 作業ツリーに仕込まれたものを実行せず、ホストの個人設定で結果が変わらないようにする */
const SAFE_ARGS = ["core.hooksPath=/dev/null", "core.fsmonitor=false", "core.excludesFile=/dev/null", "core.attributesFile=/dev/null", "commit.gpgSign=false"].flatMap((c) => ["-c", c]);

export interface Ident {
  name: string;
  email: string;
}

class GitError extends Error {
  constructor(message: string, readonly stdout: string, /** シグナルで落ちたか、起動できなければ null */ readonly exitCode: number | null = null) {
    super(message);
  }
}

/** 動いている git。中断の猶予を過ぎて CLI が終わった後に、clone を変え続けないよう、終わるときに止める。SIGTERM なら、git はロックを消して終わる */
const running = new Set<ChildProcess>();
process.on("exit", () => running.forEach((child) => child.kill("SIGTERM")));

const run = (cwd: string, args: string[], opts: { env?: NodeJS.ProcessEnv; input?: string; signal?: AbortSignal; timeout?: number } = {}) =>
  new Promise<string>((done, reject) => {
    const { env, signal, timeout } = opts;
    const child = execFile("git", args, { cwd, env, signal, timeout, maxBuffer: 256 * 1024 * 1024 }, (e, stdout, stderr) => {
      running.delete(child);
      if (e) {
        const command = args.find((a) => /^[a-z][a-z-]*$/.test(a));
        const detail = stderr.trim() || e.message;
        reject(new GitError(t(`git ${command} に失敗しました: ${detail}`, `git ${command} failed: ${detail}`), stdout, typeof e.code === "number" ? e.code : null));
      }
      else done(stdout);
    });
    running.add(child);
    child.stdin!.on("error", () => {}); // 読まずに終わった場合。理由は終了コードで分かる
    child.stdin!.end(opts.input ?? "");
  });

/** 残っていると、別のリポジトリを操作してしまう環境変数 */
const REPO_ENV = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_NAMESPACE"];

/** 認証のために、ホストの git の設定を使って実行する。作業ツリーを読み書きする操作には使わない。 */
export function hostGit(cwd: string, args: string[], opts: { signal?: AbortSignal; timeout?: number } = {}): Promise<string> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !REPO_ENV.includes(k)));
  return run(cwd, ["-c", "core.hooksPath=/dev/null", ...args], { env: { ...env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" }, ...opts });
}

/** コミットする人。オーケストレーターは環境変数で渡す。手で動かすときは、ホストの git の設定を使う。 */
export async function resolveIdent(workdir: string, env: NodeJS.ProcessEnv = process.env): Promise<Ident> {
  const config = async (key: string) => (await run(workdir, ["config", "--get", key], { env }).catch(() => "")).trim();
  const name = env.GIT_COMMITTER_NAME || (await config("user.name"));
  const email = env.GIT_COMMITTER_EMAIL || (await config("user.email"));
  if (!name || !email) {
    throw new RunFailure("GIT_IDENT_MISSING", t("コミットする人の名前が決まりません。git config --global user.name と user.email を設定してください", "Cannot determine who commits. Set user.name and user.email with git config --global"), false);
  }
  return { name, email };
}

/** 別の `.git` があると、ホストの git がその設定を読み、仕込まれたコマンドを実行しうる。git を呼ばずに探す。 */
export function findNestedGit(workdir: string): string | null {
  const dirs = [""];
  while (dirs.length > 0) {
    const dir = dirs.pop()!;
    for (const e of readdirSync(join(workdir, dir), { withFileTypes: true })) {
      const path = join(dir, e.name);
      if (e.name.toLowerCase() === ".git") {
        if (path !== ".git") return path;
      } else if (e.isDirectory()) dirs.push(path);
    }
  }
  return null;
}

/** 変えたまま push すると、変更後の CI がリポジトリの secrets を使って動く（D29） */
const CI_DIRS = [".github/workflows", ".github/actions"];

const PUSH_TIMEOUT_MS = 2 * 60_000;

export type CommitPhase = "test_impl" | "prod_impl";
const COMMIT_TYPE: Record<CommitPhase, string> = { test_impl: "test", prod_impl: "feat" };

export interface CommitInfo {
  issue: RunRequest["issue"];
  loop: number;
  phase: CommitPhase;
  summary: string;
}

/** CLI が作ったコミット */
export interface PhaseCommit {
  sha: string;
  phase: string;
  loop: string;
  files: { status: string; path: string }[];
}

export interface Diff {
  /** `状態 パス` の一覧。text を途中で切っても、すべて入る */
  files: string[];
  text: string;
  truncated: boolean;
}

/** 差分の表示に、リポジトリの設定にあるコマンドを使わせない */
const DIFF_ARGS = ["--no-ext-diff", "--no-textconv", "--no-color", "--no-renames"];

export const NOT_ERASED = t("git の中に残った認証情報を消せませんでした。この clone で git gc --prune=now を実行してください", "Could not erase the credentials left inside git. Run git gc --prune=now in this clone");

/** 消し終わっていない中身の SHA の一覧。`.git` の中に置く。コンテナからは書き換えられない */
const UNERASED_FILE = "snpa-unerased";

/** コミットと stash に入れてはいけない値 */
export interface Secret {
  tokenEnv: string;
  token: string;
}

/** 作業ツリーへの git の操作。どの操作も、先に別の `.git` が無いことを確かめる。 */
export class WorkTree {
  private readonly env: NodeJS.ProcessEnv;

  private constructor(
    private readonly workdir: string,
    ident: Ident,
    private readonly secrets: Secret[] = [],
  ) {
    // GIT_DIR などが残っていると、別のリポジトリを操作してしまう
    const inherited = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
    this.env = {
      ...inherited, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: ident.name, GIT_AUTHOR_EMAIL: ident.email, GIT_COMMITTER_NAME: ident.name, GIT_COMMITTER_EMAIL: ident.email,
    };
  }

  static async open(workdir: string, ident: Ident, secrets: Secret[] = []): Promise<WorkTree> {
    const tree = new WorkTree(workdir, ident, secrets);
    await tree.checkSupported();
    return tree;
  }

  /** コミットされていない変更を stash に退避する。退避したら true。秘密情報があれば、退避せずにすべて捨てる。git の中から消せなければ not-erased */
  async stashLeftovers(message: string): Promise<boolean | "discarded" | "not-erased"> {
    this.checkNested();
    if (!(await this.git(["status", "--porcelain", "--untracked-files=normal"]))) return false;
    // --include-untracked は、空のディレクトリも消そうとする。コンテナを消した直後のマウント先は消せないことがあり、退避が途中で止まる
    await this.git(["add", "--all"]);
    const leaks = await this.stagedLeaks();
    if (leaks.length > 0) {
      return (await this.discardAll(leaks)) ? "discarded" : "not-erased";
    }
    await this.git(["stash", "push", "--quiet", "-m", message]);
    return true;
  }

  /** 前の起動で消し終わらなかった秘密情報を、git の中から消す。無ければ null、消せなければ false。残った変更を退避した後に呼ぶ。 */
  async finishErase(): Promise<boolean | null> {
    const blobs = readUnerased(await this.unerasedPath());
    return blobs.length > 0 ? this.erase(blobs) : null;
  }

  /** 指示書はコミット済みであること。未コミットだと、退避に巻き込まれ、AI による変更を戻すこともできない。 */
  async checkSpecCommitted(specPath: string): Promise<void> {
    this.checkNested();
    const path = this.inner(specPath);
    if (path && (await this.git(["ls-files", "--others", "-z", "--", path]))) {
      throw new RunFailure("SPEC_INVALID", t(`指示書がコミットされていません: ${specPath}`, `The spec is not committed: ${specPath}`), false);
    }
  }

  /** 指示書を読むときに通るファイル（途中のリンクと、その先の実体を含む）を返す。readSpec で確かめた後に呼ぶ。 */
  async specFiles(specPath: string): Promise<string[]> {
    const lexical = this.inner(specPath);
    const real = relative(realpathSync(this.workdir), realpathSync(resolve(this.workdir, specPath)));
    const parts = lexical?.split("/") ?? [];
    const paths = new Set([...parts.map((_, i) => parts.slice(0, i + 1).join("/")), real]);
    const entries = (await this.git(["ls-tree", "-z", "HEAD", "--", ...paths])).split("\0").filter(Boolean);
    // ls-tree は、フォルダとその中のパスを一緒に渡すと、フォルダの直下のほかのファイルも返す
    return entries.filter((e) => !e.startsWith("040000 ")).map((e) => e.slice(e.indexOf("\t") + 1)).filter((path) => paths.has(path));
  }

  /**
   * 今の内容をコミットの対象にする。protect（指示書）と CI の定義への変更は戻し、戻したファイルを返す。
   * テストの前に呼び、テストのコードによる書き換えがコミットに混ざらないようにする。
   */
  async stage(protect: string[]): Promise<string[]> {
    this.checkNested();
    await this.git(["add", "--all"]);
    const changed = await this.nameStatus(["diff", "--cached", "HEAD", "--", ...protect, ...CI_DIRS]);
    const paths = (added: boolean) => changed.filter((f) => (f.status === "A") === added).map((f) => f.path);
    if (paths(true).length > 0) await this.git(["rm", "-fq", "--", ...paths(true)]);
    if (paths(false).length > 0) await this.git(["checkout", "HEAD", "--", ...paths(false)]);
    return changed.map((f) => f.path);
  }

  /**
   * filter を使う .gitattributes への変更を戻し、戻したファイルを返す。stage の後に呼ぶ。
   * コミットに入ると、次の起動から checkSupported で止まり、再開できなくなる。HEAD には無いことを確かめてあるので、戻せば済む。
   */
  async revertFilters(): Promise<string[]> {
    this.checkNested();
    const changed = (await this.nameStatus(["diff", "--cached", "HEAD"])).filter((f) => f.status !== "D" && ATTRIBUTES.test(f.path));
    const reverted: string[] = [];
    for (const { status, path } of changed) {
      if (!findFilter(await this.git(["cat-file", "blob", `:${path}`]))) continue;
      await this.git(status === "A" ? ["rm", "-fq", "--", path] : ["checkout", "HEAD", "--", path]);
      reverted.push(path);
    }
    return reverted;
  }

  /** stage した後の変更（テストが作ったものなど）を捨てる。無視されるファイルと、keep（マウント先）は残す。 */
  async discardUnstaged(keep: string[]): Promise<void> {
    this.checkNested();
    const excludes = keep.flatMap((d) => ["-e", `/${d.replace(/[\\*?[\]]/g, "\\$&")}`]);
    await this.git(["clean", "-fdq", ...excludes]);
    await this.git(["checkout-index", "--all", "--force"]);
  }

  /** stage した内容だけをコミットし、SHA を返す。変更が無ければ null。 */
  async commitStaged(info: CommitInfo): Promise<string | null> {
    this.checkNested();
    if (!(await this.git(["diff", "--cached", "--name-only", "HEAD"]))) return null;
    const message = commitMessage(info);
    const leaks = [...(await this.stagedLeaks()), ...this.textLeaks(t("コミットメッセージ", "commit message"), `${info.issue.title}\n${info.summary}\n${message}`)];
    if (leaks.length > 0) {
      const erased = await this.discardAll(leaks);
      const rest = erased ? "" : t(`。ただし、${NOT_ERASED}: ${this.workdir}`, `. However: ${NOT_ERASED}: ${this.workdir}`);
      throw this.leakFailure(leaks, t(`コミットも push もせずに、変更をすべて捨てました${rest}`, `All changes were discarded without committing or pushing${rest}`));
    }
    await this.git(["commit", "--quiet", "--no-verify", "--cleanup=whitespace", "-F", "-"], message);
    return this.head();
  }

  /** base より後に CLI が作ったコミットを、古い順に返す。 */
  async phaseCommits(base: string): Promise<PhaseCommit[]> {
    this.checkNested();
    const trailer = (key: string) => `%(trailers:key=${key},valueonly,separator=%x2C)`;
    const lines = (await this.git(["log", "--reverse", `--format=%H %x09${trailer("Snpa-Phase")}%x09${trailer("Snpa-Loop")}`, `${base}..HEAD`])).split("\n").filter(Boolean);
    const commits: PhaseCommit[] = [];
    for (const line of lines) {
      const [sha, phase, loop] = line.split("\t").map((s) => s.trim());
      if (phase) commits.push({ sha: sha!, phase, loop: loop!, files: await this.nameStatus(["diff-tree", "-r", "--no-commit-id", sha!]) });
    }
    return commits;
  }

  /** base から分かれた後の変更。maxBytes を超えた分は、行の区切りで切る。 */
  async diffSince(base: string, maxBytes: number): Promise<Diff> {
    this.checkNested();
    const range = `${base}...HEAD`;
    const files = (await this.nameStatus(["diff", range])).map((f) => `${f.status} ${f.path}`);
    return { files, ...clip(await this.git(["-c", "core.quotePath=false", "diff", ...DIFF_ARGS, range]), maxBytes) };
  }

  /** 指定したファイルについて、1 つのコミットでの変更を返す。 */
  async commitDiff(sha: string, paths: string[], maxBytes: number): Promise<string> {
    this.checkNested();
    return clip(await this.git(["-c", "core.quotePath=false", "show", "--format=", ...DIFF_ARGS, sha, "--", ...paths]), maxBytes).text;
  }

  async head(): Promise<string> {
    return (await this.git(["rev-parse", "HEAD"])).trim();
  }

  /**
   * HEAD を origin の作業ブランチに push し、push した SHA を返す。push 済みなら sha だけを返す。force は使わない。
   * 作業ツリーを読まないので、認証のためにホストの git の設定を使う。
   */
  async push(branch: string, signal: AbortSignal): Promise<{ sha: string; pushed: boolean }> {
    const sha = await this.head();
    const remote = (await this.git(["for-each-ref", "--format=%(objectname)", `refs/remotes/origin/${branch}`])).trim();
    if (remote === sha) return { sha, pushed: false };
    if (!(await this.git(["remote"])).split("\n").includes("origin")) throw new RunFailure("PUSH_REJECTED", t("push できません: origin がありません", "Cannot push: there is no origin"), false);
    const args = ["-c", "push.gpgSign=false", "push", "--porcelain", "--no-follow-tags", "--recurse-submodules=no", "origin", `HEAD:refs/heads/${branch}`];
    try {
      await hostGit(this.workdir, args, { signal, timeout: PUSH_TIMEOUT_MS });
    } catch (e) {
      const { message, stdout } = e as GitError;
      const refused = stdout.split("\n").find((l) => l.startsWith("!"));
      // 権限が無いときは、参照ごとの結果が出る前に終わる
      if (refused || /\b40[13]\b|Authentication failed|could not read Username|Permission .*denied/i.test(message)) {
        throw new RunFailure("PUSH_REJECTED", t(`push を拒否されました。人が先に push していれば、取り込んでから再開してください: ${refused?.trim() ?? message}`, `The push was rejected. If someone pushed first, merge their changes and then resume: ${refused?.trim() ?? message}`), false);
      }
      throw new RunFailure("PUSH_FAILED", message, true);
    }
    return { sha, pushed: true };
  }

  /** checkout していない clone で、起点から作業ブランチを作る。base を省くと、リモートの既定のブランチから。 */
  static async startBranch(workdir: string, ident: Ident, branch: string, base?: string): Promise<{ baseBranch: string; baseSha: string }> {
    const tree = new WorkTree(workdir, ident);
    const prefix = "refs/remotes/origin/";
    const ref = base === undefined ? (await tree.git(["symbolic-ref", `${prefix}HEAD`]).catch(() => "")).trim() : `${prefix}${base}`;
    const baseSha = ref && (await tree.git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).catch(() => "")).trim();
    if (!baseSha) throw new RunFailure("BASE_MISSING", base === undefined ? t("リモートの既定のブランチが分かりません。--base で指定してください", "Cannot tell the default branch of the remote. Specify it with --base") : t(`リモートに起点のブランチがありません: ${base}`, `The base branch does not exist on the remote: ${base}`), false);
    await tree.git(["checkout", "--quiet", "--no-track", "-b", branch, baseSha]);
    return { baseBranch: ref.slice(prefix.length), baseSha };
  }

  async currentBranch(): Promise<string | null> {
    return (await this.git(["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(() => "")).trim() || null;
  }

  /** コミットにあるファイルの内容。無ければ null */
  async readFile(rev: string, path: string): Promise<string | null> {
    return this.git(["cat-file", "blob", `${rev}:${path}`]).catch(() => null);
  }

  /** リモートの作業ブランチを取り込む。分岐していれば止める。 */
  async pull(branch: string, signal: AbortSignal): Promise<void> {
    this.checkNested();
    try {
      // GitHub で消されたブランチを「push 済み」と誤らないよう、prune する
      await hostGit(this.workdir, ["fetch", "--quiet", "--prune", "--no-recurse-submodules", "origin"], { signal });
    } catch (e) {
      signal.throwIfAborted();
      throw new RunFailure("FETCH_FAILED", t(`リモートの変更を取得できません: ${(e as Error).message}`, `Cannot fetch remote changes: ${(e as Error).message}`), true);
    }
    const remote = `refs/remotes/origin/${branch}`;
    if (!(await this.git(["for-each-ref", "--format=%(objectname)", remote]))) return;
    await this.git(["merge", "--quiet", "--ff-only", remote]).catch((e: Error) => {
      throw new RunFailure("BRANCH_DIVERGED", t(`作業ブランチ ${branch} がリモートと分岐しています。${this.workdir} で統合してから、もう一度実行してください: ${e.message}`, `The working branch ${branch} has diverged from the remote. Merge it in ${this.workdir} and run again: ${e.message}`), false);
    });
  }

  /** 人の指示書を書き込んでコミットし、SHA を返す。git から見て変更が無ければ null */
  async commitSpec(path: string, text: string, message: string): Promise<string | null> {
    this.checkNested();
    const leaks = [...this.textLeaks(path, `${path}\n${text}`), ...this.textLeaks(t("コミットメッセージ", "commit message"), message)];
    if (leaks.length > 0) throw this.leakFailure(leaks, t("指示書をコミットせずに止めました。認証情報を取り除いてください", "Stopped without committing the spec. Remove the credentials"));
    // ブランチには AI の作ったリンクもありうる。clone の外に書き込まないようにする
    const parts = path.split("/");
    const link = parts.map((_, i) => parts.slice(0, i + 1).join("/")).find((p) => lstatSync(join(this.workdir, p), { throwIfNoEntry: false })?.isSymbolicLink());
    if (link) throw new RunFailure("SPEC_INVALID", t(`作業ブランチでは、指示書のパスがシンボリックリンクです: ${link}`, `On the working branch, the spec path is a symbolic link: ${link}`), false);
    mkdirSync(dirname(join(this.workdir, path)), { recursive: true });
    writeFileSync(join(this.workdir, path), text);
    await this.git(["add", "--force", "--", path]);
    if (!(await this.git(["diff", "--cached", "--name-only", "HEAD", "--", path]))) return null;
    await this.git(["commit", "--quiet", "--no-verify", "--cleanup=whitespace", "-F", "-", "--", path], `${message}\n`);
    return this.head();
  }

  /**
   * コミットの対象にした内容のうち、秘密情報を含むもの。値がそのまま含まれる場合だけを見つける。
   * 作業ツリーのファイルではなく blob を読む。.gitattributes で文字コードが変わると、両者は違う
   */
  private async stagedLeaks(): Promise<Leak[]> {
    if (this.secrets.length === 0) return [];
    const parts = (await this.git(["diff", "--cached", "--raw", "-z", "--no-renames", "--no-abbrev", "HEAD"])).split("\0");
    const leaks: Leak[] = [];
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const [, mode, , sha, status] = parts[i]!.split(" ");
      const path = parts[i + 1]!;
      if (status === "D") continue;
      leaks.push(...this.textLeaks(path, path));
      if (mode !== "160000") leaks.push(...(await this.blobLeaks(sha!, path)));
    }
    return leaks;
  }

  /** コアダンプのような大きなファイルもありうるので、少しずつ読む。切れ目にかかる値は、前の末尾をつないで見つける */
  private blobLeaks(sha: string, path: string): Promise<Leak[]> {
    return new Promise((done, reject) => {
      const child = spawn("git", [...SAFE_ARGS, "cat-file", "blob", sha], { cwd: this.workdir, env: this.env, stdio: ["ignore", "pipe", "pipe"] });
      const overlap = Math.max(...this.secrets.map((s) => Buffer.byteLength(s.token))) - 1;
      const found = new Set<Secret>();
      let tail = Buffer.alloc(0);
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => {
        const data = Buffer.concat([tail, chunk]);
        for (const s of this.secrets) if (data.includes(s.token)) found.add(s);
        tail = data.subarray(Math.max(0, data.length - overlap));
      });
      child.stderr.on("data", (chunk: Buffer) => void (stderr += chunk));
      child.on("error", reject);
      child.on("close", (code) => {
        if (code === 0) done([...found].map(({ tokenEnv }) => ({ where: path, tokenEnv, blob: sha })));
        else reject(new GitError(t(`git cat-file に失敗しました: ${stderr.trim()}`, `git cat-file failed: ${stderr.trim()}`), ""));
      });
    });
  }

  private textLeaks(where: string, text: string): Leak[] {
    return this.secrets.filter((s) => text.includes(s.token)).map(({ tokenEnv }) => ({ where, tokenEnv }));
  }

  /** 該当する行の内容は出さず、場所の名前に含まれる値は伏せる */
  private leakFailure(leaks: Leak[], done: string): RunFailure {
    const mask = (s: string) => this.secrets.reduce((t, { token }) => t.replaceAll(token, "***"), s);
    const lines = [...new Set(leaks.map((l) => t(`- ${mask(l.where)}（${l.tokenEnv}）`, `- ${mask(l.where)} (${l.tokenEnv})`)))];
    return new RunFailure(TOKEN_IN_COMMIT, t(`コミットする内容に、レジストリのトークンや Composer の認証情報があります。${done}\n${lines.join("\n")}`, `The content to commit contains a registry token or Composer credential. ${done}\n${lines.join("\n")}`), false);
  }

  /**
   * 秘密情報を含む、コミットされていない変更をすべて消す。無視されるファイルは残る。
   * 検査のために git に入れた中身も消す。消せなければ false を返し、捨てる処理は失敗させない
   */
  private async discardAll(leaks: Leak[]): Promise<boolean> {
    // 変更を捨てた後に止まると、次の起動では作業ツリーがきれいで、消し残しに気付けない。捨てる前に記録する
    const path = await this.unerasedPath();
    const blobs = [...new Set([...readUnerased(path), ...leaks.flatMap(({ blob }) => blob ?? [])])];
    if (blobs.length > 0) {
      writeFileSync(`${path}.tmp`, blobs.join("\n"));
      renameSync(`${path}.tmp`, path);
    }
    // .gitignore への変更を戻すと、無視されていたファイルが現れることがあるので、2 回まで行う
    for (let i = 0; i < 2; i++) {
      await this.git(["add", "--all"]);
      await this.git(["reset", "--quiet", "--hard", "HEAD"]);
      if (!(await this.git(["status", "--porcelain", "--untracked-files=normal"]))) break;
    }
    return this.erase(blobs);
  }

  /** どこからも参照されない中身を消す。blobs がすべて消えたことを確かめたら、記録も消して true */
  private async erase(blobs: string[]): Promise<boolean> {
    await this.git(["prune", "--expire=now"]).catch(() => {});
    // prune は、消せないファイルがあっても成功で終わることがある
    for (const blob of blobs) if (!(await this.isMissing(blob))) return false;
    rmSync(await this.unerasedPath(), { force: true });
    return true;
  }

  /** 無いと git が答えたときだけ true。確かめる git がシグナルなどで落ちたら、残っているものとして扱う */
  private isMissing(blob: string): Promise<boolean> {
    return this.git(["cat-file", "-e", blob]).then(() => false, (e) => e instanceof GitError && e.exitCode === 1);
  }

  private async unerasedPath(): Promise<string> {
    return resolve(this.workdir, (await this.git(["rev-parse", "--git-path", UNERASED_FILE])).trimEnd());
  }

  private async nameStatus([command, ...args]: string[]): Promise<PhaseCommit["files"]> {
    const parts = (await this.git([command!, "--name-status", "--no-renames", "-z", ...args])).split("\0");
    return Array.from({ length: Math.floor(parts.length / 2) }, (_, i) => ({ status: parts[i * 2]!, path: parts[i * 2 + 1]! }));
  }

  private git(args: string[], input?: string): Promise<string> {
    return run(this.workdir, ["--literal-pathspecs", ...SAFE_ARGS, ...args], { env: this.env, input });
  }

  /** 指示書のパスを workdir からの相対にする。外なら null（readSpec が断る） */
  private inner(path: string): string | null {
    for (const root of [this.workdir, realpathSync(this.workdir)]) {
      const rel = relative(root, resolve(root, path));
      if (rel && rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel)) return rel;
    }
    return null;
  }

  private checkNested(): void {
    const path = findNestedGit(this.workdir);
    if (path) throw new RunFailure("NESTED_GIT", t(`作業ツリーの中に別の .git があります。確かめて消してください: ${path}`, `There is another .git in the work tree. Check it and remove it: ${path}`), false);
  }

  /** submodule と、git の外のプログラムで変換するファイル（LFS など）は、安全に扱えない。 */
  private async checkSupported(): Promise<void> {
    const bad = (why: string) => new RunFailure("REPO_UNSUPPORTED", t(`このリポジトリは扱えません: ${why}`, `This repository is not supported: ${why}`), false);
    const entries = (await this.git(["ls-tree", "-r", "-z", "HEAD"])).split("\0").filter(Boolean);
    for (const e of entries) {
      const [mode, , sha] = e.slice(0, e.indexOf("\t")).split(" ");
      const path = e.slice(e.indexOf("\t") + 1);
      if (mode === "160000") throw bad(t(`submodule があります: ${path}`, `it has a submodule: ${path}`));
      if (!ATTRIBUTES.test(path)) continue;
      const filter = findFilter(await this.git(["cat-file", "blob", sha!]));
      if (filter) throw bad(t(`Git LFS などの filter を使っています: ${path}: ${filter.trim()}`, `it uses a filter such as Git LFS: ${path}: ${filter.trim()}`));
    }
  }
}

const readUnerased = (path: string) => (existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : []);

interface Leak {
  /** ファイル名か「コミットメッセージ」 */
  where: string;
  tokenEnv: string;
  /** 中身に含まれるときの、git に入れた中身の SHA */
  blob?: string;
}

const ATTRIBUTES = /(^|\/)\.gitattributes$/;
/** .gitattributes の中の、filter を使う行 */
const findFilter = (text: string) => text.split("\n").find((l) => !l.trimStart().startsWith("#") && /\sfilter=\S/.test(l));

function clip(text: string, maxBytes: number): Pick<Diff, "text" | "truncated"> {
  const bytes = Buffer.from(text);
  if (bytes.length <= maxBytes) return { text, truncated: false };
  return { text: bytes.subarray(0, bytes.lastIndexOf("\n", maxBytes - 1) + 1).toString(), truncated: true };
}

/** AI の要約や issue の題名に「Closes #5」などとあっても、マージしたときに別の issue が閉じないよう、番号を離して参照と見なされない形にする。 */
const unlinkIssues = (text: string) => text.replace(/(#|\bGH-|\/(?:issues|pull|discussions)\/)(?=\d)/gi, "$1 ");

/** コミットと PR の題名。issue 番号があれば、末尾に付ける */
export function issueTitle({ id, title }: RunRequest["issue"], maxChars = Infinity): string {
  const line = unlinkIssues(title.replace(/\s+/g, " ").trim()).slice(0, maxChars);
  return id === undefined ? line : `${line} (#${id})`;
}

function commitMessage({ issue, loop, phase, summary }: CommitInfo): string {
  // Snpa- の行は最後の段落に置く。summary に似た行があっても、git は trailer として読まない
  return [`${COMMIT_TYPE[phase]}: ${issueTitle(issue)}`, unlinkIssues(summary.trim()), `Snpa-Loop: ${loop}\nSnpa-Phase: ${phase}`].filter(Boolean).join("\n\n") + "\n";
}
