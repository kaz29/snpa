import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { CHECK_SNPA_VERSIONS, CREDENTIAL_URL, forgetSetup, loadStatus, RunId, RunRequest, SCHEMA_VERSION, StatusUnreadableError, t, type Status } from "@snpa/common";
import { AUTH_ENV, selectAuth } from "./auth.js";
import { composerCredentials } from "./composer-auth.js";
import { RunFailure } from "./flow.js";
import { readIssueSpec } from "./issue.js";
import { registryTokens } from "./registries.js";
import { loadStackForRun } from "./stack.js";
import { isAlive } from "./status.js";
import { hostGit, issueTitle, NOT_ERASED, resolveIdent, WorkTree, type Ident } from "./work-tree.js";

/* run --spec と run --issue の準備（docs/human-cli.md）。人の作業ディレクトリは読むだけで、変更しない。 */

export interface SpecRunOptions {
  /** 指示書のファイル（cwd からのパス）か、本文を指示書にする issue の番号 */
  source: { spec: string } | { issue: number };
  stack: string;
  /** 利用者のスタックの置き場。省略時は ~/.snpa/stacks */
  stacksDir?: string;
  maxLoops: number;
  base?: string;
  name?: string;
  /** owner/repo */
  github?: string;
  githubApi?: string;
  runsRoot: string;
  signal: AbortSignal;
  env?: NodeJS.ProcessEnv;
  /** 利用者に知らせる注意。準備が後で失敗しても伝わるように、起きた時点で呼ぶ */
  warn?: (message: string) => void;
}

export interface Prepared {
  req: RunRequest;
  /** 人の clone で決まった、コミットする人。専用の clone からは分からないことがある */
  ident: Ident;
  /** 指示書をコミットしたら、その SHA */
  specCommit: string | null;
}

interface Spec {
  /** リポジトリの中でのパス */
  path: string;
  text: string;
  /** request に入れる issue。ファイルの指示書なら、番号は無く、題名は指示書から作る */
  issue: RunRequest["issue"];
}

const fatal = (code: string, message: string) => new RunFailure(code, message, false);
/** 改行コードの違いは、git の設定で変わるので無視する */
const sameText = (a: string | null, b: string | null) => a?.replaceAll("\r\n", "\n") === b?.replaceAll("\r\n", "\n");

/** 前提を確かめ、専用の clone を用意して、request.json を書く。前回の run があれば、続きから動くようにする。 */
export async function prepareRun(o: SpecRunOptions): Promise<Prepared> {
  const env = o.env ?? process.env;
  const file = "spec" in o.source ? await locateSpec(o.source.spec) : null;
  const repoRoot = file?.repoRoot ?? (await currentRepo());
  const { stack } = loadStackForRun(o.stacksDir, o.stack, env);
  const tokens = [...registryTokens(stack, env), ...composerCredentials(stack, env).secrets];
  if (!selectAuth(env)) throw fatal("AUTH_MISSING", t(`Claude の認証情報がありません。${AUTH_ENV.join(" か ")} を設定してください`, `Claude credentials are missing. Set ${AUTH_ENV.join(" or ")}`));
  if (!env.GITHUB_TOKEN) throw fatal("GITHUB_NOT_CONFIGURED", t("環境変数 GITHUB_TOKEN がありません。gh を使っているなら、export GITHUB_TOKEN=$(gh auth token) で設定できます", "Environment variable GITHUB_TOKEN is missing. If you use gh, set it with export GITHUB_TOKEN=$(gh auth token)"));
  const ident = await resolveIdent(repoRoot, env);
  const origin = await originOf(repoRoot);
  const github = selectRepo(origin, o.github, o.githubApi);

  const name = o.name === undefined ? null : await checkName(o.name);
  const spec = file?.spec ?? (await readIssueSpec({ ...github, token: env.GITHUB_TOKEN }, (o.source as { issue: number }).issue, o.signal));
  const { issue } = spec;
  /** 人が指示を直す場所 */
  const where = issue.id === undefined ? t(`手元の ${spec.path} `, `your local ${spec.path}`) : t(`issue #${issue.id} の本文`, `the body of issue #${issue.id}`);

  const runId = name ?? (issue.id === undefined ? defaultRunId(spec.path) : `run-issue-${issue.id}`);
  const branch = `ai/${runId}`;
  const runDir = join(resolve(o.runsRoot), github.owner, github.repo, runId);
  const [workdir, outputDir] = [join(runDir, "work"), join(runDir, "out")];
  const requestPath = join(outputDir, "request.json");

  const last = lastStatus(outputDir); // 読めなければ、何も変える前に止める
  const isNew = !existsSync(workdir);
  let base: RunRequest["git"];
  let previous: Status | null = null;
  if (isNew) {
    base = await createClone({ origin, branch, base: o.base, runDir, ident, signal: o.signal });
  } else {
    previous = last;
    if (previous && isAlive(previous)) throw fatal("RUN_ACTIVE", t(`この指示書の run は実行中です: ${runId}（強制終了した直後なら、2 分ほど待ってください）`, `A run of this spec is still running: ${runId} (if you just killed it, wait about 2 minutes)`));
    base = checkSameRun(readRequest(requestPath), { spec, github, base: o.base, runId });
  }

  const write = (loopStart: number): RunRequest => {
    const req = RunRequest.parse({
      schemaVersion: SCHEMA_VERSION, runId, mode: isNew ? "new" : "resume", issue, specPath: spec.path, stack: o.stack,
      maxLoops: o.maxLoops, loopStart: Math.min(loopStart, o.maxLoops), outputDir, workdir, git: base, github,
    });
    mkdirSync(outputDir, { recursive: true });
    writeFileSync(`${requestPath}.tmp`, JSON.stringify(req, null, 2));
    renameSync(`${requestPath}.tmp`, requestPath);
    return req;
  };
  if (isNew) {
    write(0); // work があれば、起点を書いた request.json も必ずあるようにする
    renameSync(`${workdir}.tmp`, workdir);
  }

  const tree = await WorkTree.open(workdir, ident, tokens);
  if (!isNew) {
    if ((await tree.currentBranch()) !== branch) throw fatal("BRANCH_MISMATCH", t(`専用の clone のブランチが変わっています。${branch} に戻してください: ${workdir}`, `The branch of the dedicated clone has changed. Switch back to ${branch}: ${workdir}`));
    const leftovers = await tree.stashLeftovers(t(`snpa: ${runId} の書きかけ`, `snpa: unfinished work of ${runId}`)); // 強制終了で残ったもの
    if (leftovers) forgetSetup(outputDir);
    if (leftovers === "discarded" || leftovers === "not-erased") o.warn?.(t(
      `前回の書きかけにレジストリのトークンや Composer の認証情報があるので、stash に退避せず、コミットされていない変更をすべて捨てました: ${workdir}`,
      `The unfinished work from last time contains a registry token or Composer credential, so all uncommitted changes were discarded instead of stashed: ${workdir}`,
    ));
    if (leftovers === "not-erased") o.warn?.(`${NOT_ERASED}: ${workdir}`);
    const before = await tree.readFile("HEAD", spec.path);
    await tree.pull(branch, o.signal);
    const after = await tree.readFile("HEAD", spec.path);
    if (!sameText(before, after) && !sameText(after, spec.text)) {
      // 取り込んだ後に止めるので、次は手元の内容を使う。毎回止めると、両方を合わせた内容で進められない
      throw fatal("SPEC_CONFLICT", t(
        `作業ブランチ ${branch} の指示書が、${where}とは別に変更されています。必要な変更を${where}に取り込んでから、もう一度実行してください（次は${where}を、そのまま使います）`,
        `The spec on the working branch ${branch} has been changed separately from ${where}. Bring the changes you need into ${where} and run again (next time ${where} is used as is)`,
      ));
    }
  }
  const specCommit = sameText(await tree.readFile("HEAD", spec.path), spec.text)
    ? null
    : await tree.commitSpec(spec.path, spec.text, `docs(spec): ${issueTitle(issue)}`);
  const changed = previous !== null && !sameText(await tree.readFile(previous.headSha ?? "HEAD", spec.path), spec.text);
  return { req: write(loopStartAfter(previous, changed)), ident, specCommit };
}

function lastStatus(outputDir: string): Status | null {
  try {
    return loadStatus(outputDir);
  } catch (e) {
    if (!(e instanceof StatusUnreadableError)) throw e;
    throw fatal("STATUS_UNREADABLE", t(`前回の run の ${e.message}\n何も変更していません。${CHECK_SNPA_VERSIONS}`, `Previous run: ${e.message}\nNothing was changed. ${CHECK_SNPA_VERSIONS}`));
  }
}

/** 前回の終わり方から、始めるループを決める。0 は仕様分析から。 */
export function loopStartAfter(previous: Pick<Status, "state" | "loop"> | null, specChanged: boolean): number {
  if (!previous || previous.state === "succeeded" || previous.state === "loop_exceeded") return 0;
  // 質問への答えは指示書に書かれるので、blocked では変わっているのが普通
  if (previous.state !== "blocked" && specChanged) return 0;
  return previous.loop.current;
}

/** cwd のあるリポジトリ */
async function currentRepo(): Promise<string> {
  const root = await hostGit(process.cwd(), ["rev-parse", "--show-toplevel"]).catch(() => {
    throw fatal("REPO_NOT_FOUND", t(`git リポジトリの中ではありません: ${process.cwd()}\n--issue は、対象リポジトリの clone の中で実行してください`, `Not inside a git repository: ${process.cwd()}\nRun --issue inside a clone of the target repository`));
  });
  return root.replace(/\n$/, "");
}

async function locateSpec(arg: string): Promise<{ repoRoot: string; spec: Spec }> {
  const bad = (why: string) => fatal("SPEC_INVALID", t(`指示書を使えません: ${arg}: ${why}`, `Cannot use the spec: ${arg}: ${why}`));
  const stat = lstatSync(resolve(arg), { throwIfNoEntry: false });
  if (!stat) throw bad(t("ファイルがありません", "the file does not exist"));
  if (stat.isSymbolicLink()) throw bad(t("シンボリックリンクです。リンク先を直接指定してください", "it is a symbolic link. Specify the link target directly"));
  if (!stat.isFile()) throw bad(t("ファイルではありません", "not a file"));
  const real = realpathSync.native(resolve(arg)); // macOS で、大文字と小文字の違うパスを別の run にしない
  const text = readFileSync(real, "utf8");
  if (!text.trim()) throw bad(t("空です", "it is empty"));
  let repoRoot: string;
  try {
    repoRoot = realpathSync.native((await hostGit(dirname(real), ["rev-parse", "--show-toplevel"])).replace(/\n$/, ""));
  } catch {
    throw bad(t("git リポジトリの中にありません", "it is not inside a git repository"));
  }
  const rel = relative(repoRoot, real);
  if (rel.startsWith("..") || isAbsolute(rel)) throw bad(t("git リポジトリの中にありません", "it is not inside a git repository"));
  // 終了コードは、対象なら 0、対象でなければ 1
  const ignored = await hostGit(repoRoot, ["check-ignore", "--", rel]).then(() => true, () => false);
  if (ignored) throw bad(t(".gitignore などで無視されています。指示書はコミットして push するので、対象から外してください", "it is ignored by .gitignore or similar. The spec is committed and pushed, so stop ignoring it"));
  const path = process.platform === "darwin" ? rel.normalize("NFC") : rel;
  return { repoRoot, spec: { path, text, issue: { title: specTitle(path, text) } } };
}

/** 最初の見出し。無ければファイル名 */
function specTitle(path: string, text: string): string {
  const heading = text.replace(/^(```|~~~)[^]*?^\1/gm, "").match(/^#[ \t]+(.*\S)/m)?.[1]?.replace(/\s+#+$/, "");
  return heading || basename(path, extname(path));
}

function defaultRunId(path: string): string {
  const slug = basename(path, extname(path)).replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  return ["spec", slug, createHash("sha256").update(path).digest("hex").slice(0, 6)].filter(Boolean).join("-");
}

async function checkName(name: string): Promise<string> {
  const bad = (why: string) => fatal("NAME_INVALID", t(`--name を使えません: ${JSON.stringify(name)}: ${why}`, `Cannot use --name: ${JSON.stringify(name)}: ${why}`));
  if (!RunId.safeParse(name).success) throw bad(t("使えるのは [A-Za-z0-9._-] だけです", "only [A-Za-z0-9._-] can be used"));
  if (/^issue-\d+$/i.test(name)) throw bad(t("オーケストレーターの run と重なります", "it collides with orchestrator runs"));
  await hostGit("/", ["check-ref-format", `refs/heads/ai/${name}`]).catch(() => { throw bad(t("ブランチ名にできません", "it cannot be a branch name")); });
  return name;
}

/** 人の clone の origin。専用の clone は別の場所に作るので、相対パスは絶対パスに直す。 */
async function originOf(repoRoot: string): Promise<string> {
  const url = (await hostGit(repoRoot, ["config", "--get", "remote.origin.url"]).catch(() => "")).trim();
  if (!url) throw fatal("ORIGIN_MISSING", t(`リポジトリに origin がありません: ${repoRoot}`, `The repository has no origin: ${repoRoot}`));
  if (CREDENTIAL_URL.test(url)) throw fatal("CREDENTIAL_IN_CLONE", t("origin の URL に認証情報があります。clone はコンテナから読めるので、URL から外してください", "The origin URL contains credentials. The clone is readable from the container, so remove them from the URL"));
  const isPath = !url.includes("://") && !/^[^/]*:/.test(url);
  return isPath ? resolve(repoRoot, url) : url;
}

const NAME = /^(?!\.{1,2}$)[A-Za-z0-9._-]+$/;

/** PR を作るリポジトリ。URL から確実に読めるのは github.com だけ。 */
export function selectRepo(origin: string, given?: string, apiBase = "https://api.github.com"): NonNullable<RunRequest["github"]> {
  if (!URL.canParse(apiBase)) throw fatal("GITHUB_NOT_CONFIGURED", t(`--github-api が URL ではありません: ${apiBase}`, `--github-api is not a URL: ${apiBase}`));
  const fromUrl = origin.match(/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^/]+\/[^/]+?)(?:\.git)?\/?$/i)?.[1];
  const [owner, repo, ...rest] = (given ?? fromUrl ?? "").split("/");
  if (given === undefined && !fromUrl) throw fatal("GITHUB_NOT_CONFIGURED", t(
    `origin から GitHub のリポジトリが分かりません: ${origin}\n--github <owner/repo> を付けてください（GitHub Enterprise Server なら --github-api も）`,
    `Cannot tell the GitHub repository from origin: ${origin}\nAdd --github <owner/repo> (and --github-api for GitHub Enterprise Server)`,
  ));
  if (rest.length > 0 || !NAME.test(owner ?? "") || !NAME.test(repo ?? "")) throw fatal("GITHUB_NOT_CONFIGURED", t(`GitHub のリポジトリは owner/repo の形で指定してください: ${given ?? fromUrl}`, `Specify the GitHub repository as owner/repo: ${given ?? fromUrl}`));
  return { owner: owner!, repo: repo!, apiBase };
}

/** work.tmp に clone し、作業ブランチを作る。 */
async function createClone(o: { origin: string; branch: string; base?: string; runDir: string; ident: Ident; signal: AbortSignal }): Promise<RunRequest["git"]> {
  const remote = (args: string[]) =>
    hostGit("/", args, { signal: o.signal }).catch((e: Error) => {
      o.signal.throwIfAborted();
      throw new RunFailure("CLONE_FAILED", t(`リポジトリを取得できません: ${e.message}`, `Cannot fetch the repository: ${e.message}`), true);
    });
  if (await remote(["ls-remote", "--heads", o.origin, `refs/heads/${o.branch}`])) {
    throw fatal("BRANCH_EXISTS", t(
      `リモートに ${o.branch} がすでにあります。別の人やマシンの run に積まないよう、--name で別の名前を付けてください`,
      `${o.branch} already exists on the remote. To avoid adding to a run of another person or machine, give another name with --name`,
    ));
  }
  const tmp = join(o.runDir, "work.tmp");
  rmSync(tmp, { recursive: true, force: true }); // 前回、途中で落ちたもの
  mkdirSync(o.runDir, { recursive: true });
  await remote(["clone", "--quiet", "--no-checkout", "--", o.origin, tmp]);
  return { ...(await WorkTree.startBranch(tmp, o.ident, o.branch, o.base)), branch: o.branch, draftPr: true };
}

function readRequest(path: string): RunRequest {
  try {
    return RunRequest.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch (e) {
    throw fatal("REQUEST_INVALID", t(`前回の request.json を読めません。--name で別の run にしてください: ${path}: ${(e as Error).message}`, `Cannot read the previous request.json. Use --name to make another run: ${path}: ${(e as Error).message}`));
  }
}

/** 別の run に積まないよう、前回と同じ対象か確かめ、git の設定を引き継ぐ。 */
function checkSameRun(last: RunRequest, now: { spec: Spec; github: NonNullable<RunRequest["github"]>; base?: string; runId: string }): RunRequest["git"] {
  const differ = (what: string, was: string) => fatal("RUN_MISMATCH", t(`${now.runId} は、${what}が違う run です（前回: ${was}）。--name で別の名前を付けてください`, `${now.runId} is a run with a different ${what} (previous: ${was}). Give another name with --name`));
  if (last.specPath !== now.spec.path) throw differ(t("指示書", "spec"), last.specPath);
  if (last.github?.apiBase !== now.github.apiBase) throw differ(t("GitHub の API", "GitHub API"), last.github?.apiBase ?? t("無し", "none"));
  if (now.base !== undefined && now.base !== last.git.baseBranch) throw differ(t("起点のブランチ", "base branch"), last.git.baseBranch);
  return last.git;
}
