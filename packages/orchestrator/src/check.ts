import { execFile } from "node:child_process";
import { accessSync, constants, existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { CREDENTIAL_URL, DOCTOR_WARN, singleQuote, t } from "@snpa/common";
import { GitHubTracker } from "./adapters/github.js";
import { authEntries, droppedAliasMessage, githubTokenName, missingAuthMessage, type AuthEntry } from "./orchestrator/auth.js";
import type { Config } from "./orchestrator/config.js";
import { GitOps } from "./orchestrator/git.js";
import { RunsRootError, checkOwner, runningNote } from "./orchestrator/runs-root.js";
import { REMOVED_COPILOT, usesRemovedCopilot } from "./proposer/removed.js";

/* 起動前の点検（snpa start --check）。sandbox 側の前提は、sandbox.cli の doctor に任せる */

export interface Check {
  /** ng があれば、issue に着手しても失敗する。warn は動くが、確かめたほうがよい */
  level: "ok" | "warn" | "ng";
  name: string;
  /** 状態と、ok でなければ直し方 */
  detail: string;
}

export interface CheckOptions {
  config: Config;
  token: string | undefined;
  /** このプロジェクトの子プロセスに渡す環境変数（projectEnv）。省略すれば process.env */
  env?: NodeJS.ProcessEnv;
  /** 完了の hook に渡す環境変数（hookEnv）。コマンドを PATH から探すのに使う。省略すれば env */
  hookEnv?: NodeJS.ProcessEnv;
  /** auth に指定したのに、環境変数が無いか空のもの */
  missing?: AuthEntry[];
  /** 使わない認証情報と同じ値なので、env から除いた変数の名前 */
  dropped?: string[];
  fetch?: typeof fetch;
}

const API_TIMEOUT_MS = 15_000;
const COMMAND_TIMEOUT_MS = 60_000;
const ok = (name: string, detail: string): Check => ({ level: "ok", name, detail });
const warn = (name: string, detail: string): Check => ({ level: "warn", name, detail });
const ng = (name: string, detail: string): Check => ({ level: "ng", name, detail });

/** 設定の値が実際に使えるかを点検する。GitHub とリモートのリポジトリは変更しない。 */
export async function diagnose({ config, token, env = process.env, hookEnv = env, missing = [], dropped = [], fetch: f = fetch }: CheckOptions): Promise<Check[]> {
  const auth = missing.map((e) => ng(t("認証情報", "Credentials"), missingAuthMessage(e)));
  if (dropped.length) auth.push(warn(t("認証情報", "Credentials"), droppedAliasMessage(dropped, config.hooks?.review && hookEnv)));
  // 専用のトークンが無ければ、GitHub は確かめられない（理由は「認証情報」の NG が示す）
  const noToken = missing.some((e) => e.field === "githubTokenEnv");
  // 渡せた値だけを、doctor の出力に書き添える
  const passed = authEntries(config.auth).filter((e) => !missing.some((m) => m.field === e.field));
  const groups = await Promise.all([
    noToken ? [] : checkGitHub(config, token, f),
    checkRemote(config, env),
    checkRunsRootAndSandbox(config, env, passed),
    checkProposer(config, env),
  ]);
  return [...auth, ...groups.flat(), ...checkHooks(config, hookEnv)];
}

async function checkGitHub({ repo, labels, auth }: Config, token: string | undefined, f: typeof fetch): Promise<Check[]> {
  const [issues, body, label, pulls] = [t("GitHub の issue", "GitHub issues"), t("issue の本文", "Issue body"), t("ラベル", "Labels"), t("GitHub の PR", "GitHub PRs")];
  const tokenName = githubTokenName(auth);
  if (!token) return [ng(issues, t("環境変数 GITHUB_TOKEN が未設定です。gh を使っているなら、export GITHUB_TOKEN=$(gh auth token) で設定できます", "The environment variable GITHUB_TOKEN is not set. If you use gh, you can set it with export GITHUB_TOKEN=$(gh auth token)"))];
  const tracker = new GitHubTracker({
    owner: repo.owner, repo: repo.name, token, apiBase: repo.apiBase,
    fetch: (url, init) => f(url, { ...init, signal: AbortSignal.timeout(API_TIMEOUT_MS) }),
  });
  try {
    await tracker.listByLabel(labels.ready);
  } catch (e) {
    return [ng(issues, t(`読めません。${tokenName} が有効で、このリポジトリの Issues の権限があるか、repo.owner / repo.name / repo.apiBase が正しいかを確かめてください: ${reason(e)}`, `Cannot read. Check that ${tokenName} is valid and has the Issues permission for this repository, and that repo.owner / repo.name / repo.apiBase are correct: ${reason(e)}`))];
  }
  const readable = ok(issues, t(`${repo.owner}/${repo.name} を読めます（書き込みの権限は確かめていません）`, `Can read ${repo.owner}/${repo.name} (write permission was not checked)`));
  const [bodyCheck, labelChecks, pullCheck] = await Promise.all([
    tracker.readGraphql().then(
      () => ok(body, t("GraphQL で読めます", "Can read through GraphQL")),
      (e) => warn(body, t(`GraphQL で読めないので、\`spec:\` の行が無い issue（本文を指示書にするもの）には着手できません。repo.apiBase と、${tokenName} の権限を確かめてください: ${reason(e)}`, `Cannot read through GraphQL, so issues without a \`spec:\` line (whose body is the spec) cannot be started. Check repo.apiBase and the permissions of ${tokenName}: ${reason(e)}`)),
    ),
    tracker.listLabels().then((l) => checkLabels(l, labels, repo), (e) => [ng(label, t(`一覧を取得できません: ${reason(e)}`, `Cannot get the list: ${reason(e)}`))]),
    // 足りないと、Claude が実装を終えた後の PR の作成で失敗する
    tracker.readForPullRequest(repo.baseBranch).then(
      () => ok(pulls, t("ブランチと PR を読めます（書き込みの権限は確かめていません）", "Can read branches and PRs (write permission was not checked)")),
      (e) => ng(pulls, t(`ブランチか PR を読めないので、PR を作れません。repo.baseBranch と、${tokenName} に Contents の読み取りと Pull requests の書き込みの権限があるかを確かめてください: ${reason(e)}`, `Cannot read branches or PRs, so PRs cannot be created. Check repo.baseBranch, and that ${tokenName} has read permission for Contents and write permission for Pull requests: ${reason(e)}`)),
    ),
  ]);
  return [readable, bodyCheck, ...labelChecks, pullCheck];
}

function checkLabels(existing: string[], labels: Config["labels"], repo: Config["repo"]): Check[] {
  const name = t("ラベル", "Labels");
  const missing = Object.values(labels).filter((l) => !existing.includes(l));
  if (missing.length === 0) return [ok(name, Object.values(labels).join(t("、", ", ")))];
  return missing.map((l) => {
    // GitHub は大文字と小文字を区別しないが、オーケストレーターは区別するので、付いていても気づけない
    const similar = existing.find((x) => x.toLowerCase() === l.toLowerCase());
    if (similar) return ng(name, t(`設定は ${l} ですが、リポジトリでは ${similar} です。大文字と小文字をそろえてください`, `The config says ${l}, but the repository has ${similar}. Make the letter case match`));
    const host = new URL(repo.apiBase).host;
    const target = `${host === "api.github.com" ? "" : `${host}/`}${repo.owner}/${repo.name}`;
    const fix = `gh label create ${singleQuote(l)} --repo ${singleQuote(target)}`;
    return l === labels.ready
      ? ng(name, t(`${l} がリポジトリにありません。issue に付けられず、着手できません: ${fix}`, `${l} does not exist in the repository. It cannot be added to issues, so no work can be started: ${fix}`))
      : warn(name, t(`${l} がリポジトリにありません。必要になったときに GitHub が作りますが、先に作っておくと確実です: ${fix}`, `${l} does not exist in the repository. GitHub creates it when needed, but it is safer to create it beforehand: ${fix}`));
  });
}

async function checkRemote({ repo, git: ident, runsRoot, auth }: Config, env: NodeJS.ProcessEnv): Promise<Check[]> {
  const [read, push] = ["cloneUrl", "push"];
  if (CREDENTIAL_URL.test(repo.cloneUrl)) {
    // URL は表示しない。git を動かすとエラーに出るので、この先も確かめない
    return [ng(read, t("認証情報が埋め込まれています。clone はコンテナから読めるので、sandbox が CREDENTIAL_IN_CLONE で止まります。URL から外し、git の credential helper（gh auth setup-git など）か SSH を使ってください", "Credentials are embedded in the URL. The container can read the clone, so the sandbox stops with CREDENTIAL_IN_CLONE. Remove them from the URL and use a git credential helper (such as gh auth setup-git) or SSH"))];
  }
  const git = new GitOps(ident, { env });
  // run の clone と同じ認証が選ばれるよう、runsRoot の下の一時リポジトリで点検する
  let gitDir: string;
  let base: string | undefined;
  try {
    const temp = makeTempUnder(runsRoot);
    gitDir = temp.dir;
    base = temp.base;
  } catch {
    // runsRoot の NG は、runsRoot の点検が出す
    gitDir = mkdtempSync(join(tmpdir(), "snpa-check-"));
  }
  try {
    const checks = await checkRepository(git, gitDir, repo, githubTokenName(auth));
    return base === undefined || base === runsRoot ? checks : unsettled(checks, base, runsRoot);
  } finally {
    rmSync(gitDir, { recursive: true, force: true });
  }
}

async function checkRepository(git: GitOps, gitDir: string, repo: Config["repo"], tokenName: string): Promise<Check[]> {
  const [read, push] = ["cloneUrl", "push"];
  try {
    await git.initProbe(gitDir);
  } catch (e) {
    // リモートの問題ではないので、cloneUrl の NG にしない
    return [ng(t("点検用の一時リポジトリ", "Temporary repository for checks"), t(`${gitDir} に作れません。このマシンの git が動くか、書き込めるかを確かめてください（cloneUrl と push は確かめていません）: ${reason(e)}`, `Cannot create it in ${gitDir}. Check that git works on this machine and that the location is writable (cloneUrl and push were not checked): ${reason(e)}`))];
  }
  try {
    if (!(await git.remoteHasBranch(gitDir, repo.cloneUrl, repo.baseBranch))) {
      return [ng(read, t(`ブランチ ${repo.baseBranch} がありません。repo.baseBranch を確かめてください: ${repo.cloneUrl}`, `Branch ${repo.baseBranch} does not exist. Check repo.baseBranch: ${repo.cloneUrl}`))];
    }
  } catch (e) {
    return [ng(read, t(`読めません。repo.cloneUrl と、このマシンの git の認証（${tokenName} は使いません）を確かめてください: ${reason(e)}`, `Cannot read. Check repo.cloneUrl and the git authentication of this machine (${tokenName} is not used): ${reason(e)}`))];
  }
  const readable = ok(read, t(`${repo.cloneUrl}（${repo.baseBranch}）`, `${repo.cloneUrl} (${repo.baseBranch})`));
  try {
    await git.tryPush(gitDir, repo.cloneUrl);
    return [readable, ok(push, t("できます（--dry-run で確認。ブランチの保護などの規則は確かめていません）", "Possible (checked with --dry-run; rules such as branch protection were not checked)"))];
  } catch (e) {
    return [readable, ng(push, t(`できません。このマシンの git の認証（${tokenName} は使いません）に、書き込みの権限があるか確かめてください: ${reason(e)}`, `Not possible. Check that the git authentication of this machine (${tokenName} is not used) has write permission: ${reason(e)}`))];
  }
}

/**
 * runsRoot がまだ無いときは、親の下で確かめた結果になる。run と認証が違うことがあるので、OK は注意に落とす。NG はそのまま。
 * 直し方（runsRoot を作ってから確かめ直す）も示す。
 */
function unsettled(checks: Check[], base: string, runsRoot: string): Check[] {
  const note = t(`runsRoot（${runsRoot}）がまだ無いので、${base} の下で確かめました。run と結果が違うことがあります。runsRoot を作ってから、もう一度 --check を実行してください`, `runsRoot (${runsRoot}) does not exist yet, so this was checked under ${base}. The result may differ for a run. Create runsRoot and run --check again`);
  return checks.map((c) => ({ ...c, level: c.level === "ok" ? "warn" : c.level, detail: `${c.detail}\n${note}` }));
}

/** runsRoot の下（まだ無ければ、存在するいちばん近い親の下）に一時ディレクトリを作る。runsRoot は作らない。作れなければ例外 */
function makeTempUnder(runsRoot: string): { base: string; dir: string } {
  let base = runsRoot;
  while (!existsSync(base) && dirname(base) !== base) base = dirname(base);
  if (!statSync(base).isDirectory()) throw new Error(t(`${base} はディレクトリではありません`, `${base} is not a directory`));
  return { base, dir: mkdtempSync(join(base, ".snpa-check-")) };
}

/** sandbox CLI は、起動した場所とは別の場所（run の clone）で動く。相対パスを見つけられるよう、runsRoot に作った一時ディレクトリで動かす。 */
async function checkRunsRootAndSandbox(config: Config, env: NodeJS.ProcessEnv, passed: AuthEntry[]): Promise<Check[]> {
  const { runsRoot } = config;
  const name = "runsRoot";
  let dir: string | undefined;
  let root: Check;
  try {
    const temp = makeTempUnder(runsRoot);
    dir = temp.dir;
    root = ok(name, temp.base === runsRoot ? runsRoot : t(`${runsRoot}（まだ無いので、snpa start の起動時に作ります）`, `${runsRoot} (does not exist yet; snpa start creates it when it starts)`));
  } catch (e) {
    root = ng(name, t(`書き込めません。場所と権限を確かめてください: ${runsRoot}: ${reason(e)}`, `Cannot write. Check the location and its permissions: ${runsRoot}: ${reason(e)}`));
  }
  if (root.level === "ok") {
    try {
      checkOwner(config);
    } catch (e) {
      if (!(e instanceof RunsRootError)) throw e;
      root = ng(name, e.message);
    }
  }
  // 動いている snpa start の設定を点検しただけのこともあるので、NG にはしない
  const note = runningNote(runsRoot);
  const running = note === null ? [] : [warn(name, note)];
  const cwd = dir ?? mkdtempSync(join(tmpdir(), "snpa-check-"));
  try {
    return [root, ...running, await checkSandbox(config, cwd, env, passed)];
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

async function checkSandbox({ sandbox, defaultStack, git }: Config, cwd: string, env: NodeJS.ProcessEnv, passed: AuthEntry[]): Promise<Check> {
  const name = "sandbox.cli";
  const args = ["doctor", ...(defaultStack === undefined ? [] : ["--stack", defaultStack])];
  // run と同じ環境変数で動かす
  const ident = { GIT_AUTHOR_NAME: git.userName, GIT_AUTHOR_EMAIL: git.userEmail, GIT_COMMITTER_NAME: git.userName, GIT_COMMITTER_EMAIL: git.userEmail };
  const r = await exec([...sandbox.cli, ...args], { cwd, env: { ...env, ...ident } });
  if (r.ok) {
    const notes = r.stdout.split("\n").filter((l) => Object.values(DOCTOR_WARN).some((mark) => l.startsWith(mark)));
    return notes.length > 0 ? warn(name, t(`doctor は通りましたが、注意があります\n${notes.join("\n")}`, `doctor passed, but there are warnings\n${notes.join("\n")}`)) : ok(name, t("doctor が通りました", "doctor passed"));
  }
  if (r.stdout.trim()) {
    // doctor は、子プロセス内の名前で表示する
    const names = passed.map((e) => t(`\n${e.target} には ${e.variable} の値を渡しています`, `\n${e.target} receives the value of ${e.variable}`)).join("");
    return ng(name, t(`doctor が通りません\n${r.stdout.trim()}${names}`, `doctor failed\n${r.stdout.trim()}${names}`));
  }
  return ng(name, t(`doctor を実行できません。起動した場所とは別の場所で動かすので、パスは絶対パスで書いてください: ${r.message}`, `Cannot run doctor. It runs in a different place from where you started, so write the path as an absolute path: ${r.message}`));
}

async function checkProposer({ proposer }: Config, env: NodeJS.ProcessEnv): Promise<Check> {
  const name = "proposer.command";
  if (!proposer) return ng(name, t('未設定です。回答案を作るコマンドを指定してください（例: "command": ["snpa", "propose", "claude"]）', 'Not set. Specify the command that drafts answers (for example: "command": ["snpa", "propose", "claude"])'));
  if (usesRemovedCopilot(proposer.command)) return ng(name, REMOVED_COPILOT);
  const r = await exec([...proposer.command, "--check"], { env });
  return r.ok
    ? ok(name, t(`起動できます（AI の認証は確かめていません）${r.stdout.trim() ? `: ${r.stdout.trim().split("\n")[0]}` : ""}`, `Can be run (AI authentication was not checked)${r.stdout.trim() ? `: ${r.stdout.trim().split("\n")[0]}` : ""}`))
    : ng(name, t(`--check を付けて実行すると失敗します。コマンドの場所と、使う AI の CLI が入っているかを確かめてください（自作のコマンドは --check に対応させてください）: ${r.message}`, `Fails when run with --check. Check the location of the command and that the AI CLI it uses is installed (make your own command support --check): ${r.message}`));
}

/** 呼ぶと本当に依頼が飛ぶので、実行せずに、見つかって実行できるかだけを見る */
function checkHooks({ hooks }: Config, env: NodeJS.ProcessEnv): Check[] {
  if (!hooks?.review) return [];
  const name = "hooks.review.command";
  const command = hooks.review.command[0]!;
  // run と同じく、`/` があれば起動した場所から見たパス、無ければ PATH から探す
  const candidates = command.includes("/") ? [resolve(command)] : (env.PATH ?? "").split(delimiter).map((dir) => resolve(dir, command));
  const found = candidates.find((path) => {
    try {
      accessSync(path, constants.X_OK);
      return statSync(path).isFile();
    } catch {
      return false;
    }
  });
  if (found) return [ok(name, t(`実行できます: ${found}（依頼が飛ばないよう、コマンドは実行していません）`, `Can be executed: ${found} (the command was not run, so that no request is sent)`))];
  const problem = candidates.some((path) => existsSync(path)) ? t("実行できません。ファイルに実行の権限を付けてください", "cannot be executed. Give the file execute permission") : t("見つかりません。パスを確かめてください（相対パスは、起動する場所から見ます）", "was not found. Check the path (a relative path is resolved from where you start)");
  return [ng(name, t(`${command} が${problem}（コマンドは実行していません）`, `${command} ${problem} (the command was not run)`))];
}

type ExecResult = { ok: true; stdout: string } | { ok: false; stdout: string; message: string };

async function exec([cmd, ...args]: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): Promise<ExecResult> {
  const p = promisify(execFile)(cmd!, args, { ...opts, encoding: "utf8", timeout: COMMAND_TIMEOUT_MS });
  p.child.stdin?.on("error", () => {}); // 読まずに終了した場合
  p.child.stdin?.end();
  try {
    return { ok: true, stdout: (await p).stdout };
  } catch (e) {
    return { ok: false, stdout: (e as { stdout?: string }).stdout ?? "", message: reason(e) };
  }
}

/** 失敗の理由。コマンドなら stderr を、通信なら元の原因を優先する */
function reason(e: unknown): string {
  const { message, stderr, killed, cause } = e as Error & { stderr?: string; killed?: boolean };
  if (killed) return t("時間内に終わりませんでした", "Did not finish in time");
  const text = stderr?.trim() || (cause instanceof Error ? `${message}: ${cause.message}` : message);
  return text.length > 1_000 ? `${text.slice(0, 1_000)}…` : text;
}

const MARK = { ok: "OK  ", warn: t(DOCTOR_WARN.ja, DOCTOR_WARN.en), ng: "NG  " } as const;

export function formatChecks(checks: Check[]): string {
  const count = (level: Check["level"]) => checks.filter((c) => c.level === level).length;
  const lines = checks.map((c) => `${MARK[c.level]} ${c.name}: ${c.detail.replaceAll("\n", "\n     ")}`);
  const summary = count("ng") ? t(`NG が ${count("ng")} 件あります。直してから起動してください`, `NG: ${count("ng")}. Fix them before starting`) : t("起動する前提はそろっています", "The prerequisites for starting are met");
  return `${lines.join("\n")}\n\n${summary}${count("warn") ? t(`（注意 ${count("warn")} 件）`, ` (warnings: ${count("warn")})`) : ""}`;
}
