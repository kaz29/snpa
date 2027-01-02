import { existsSync, lstatSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { canonical, shellQuote, t } from "@snpa/common";
import { DEFAULT_CONFIG, isDefaultConfigTracked, isRunsRootTracked, localGit, printable, repositoryRoot, RUNS_ROOT } from "./default-config.js";
import { Config } from "./orchestrator/config.js";
import { GitOps } from "./orchestrator/git.js";
import { defaultProjectsDir } from "./projects.js";

const USAGE = t(`usage: snpa init [-f <path>] [--stack <name>]
       snpa init --project [<name>] [--projects-dir <dir>] [--stack <name>]
  対象リポジトリの中で実行し、設定ファイルを作る
  -f, --file <path>         作る場所（既定はリポジトリの直下の ${DEFAULT_CONFIG}）
      --project [<name>]    snpa start --all のプロジェクトとして作る（<置き場>/<name>/config.yaml）。
                            <name> の既定は origin のリポジトリ名。-f とは一緒に使えない
      --projects-dir <dir>  --project の置き場（既定は ~/.snpa/projects）
      --stack <name>        defaultStack に書くスタック`, `usage: snpa init [-f <path>] [--stack <name>]
       snpa init --project [<name>] [--projects-dir <dir>] [--stack <name>]
  Run inside the target repository to create a config file
  -f, --file <path>         Where to create it (default: ${DEFAULT_CONFIG} at the repository root)
      --project [<name>]    Create it as a project for snpa start --all (<projects dir>/<name>/config.yaml).
                            <name> defaults to the repository name of origin. Cannot be used with -f
      --projects-dir <dir>  Projects directory for --project (default: ~/.snpa/projects)
      --stack <name>        Stack to write as defaultStack`);

/** 理由と直し方を示して止める。message はそのまま利用者に見せる */
class InitError extends Error {}

/** --project の指定。name を省くと、origin のリポジトリ名 */
interface ProjectTarget {
  name?: string;
  /** --projects-dir の指定 */
  dir?: string;
}

function readArgs(args: string[]) {
  try {
    const { values, positionals } = parseArgs({
      args,
      // --project は値を省略できるが、parseArgs は扱えないので、名前は位置引数で受け取る
      allowPositionals: true,
      options: { file: { type: "string", short: "f" }, stack: { type: "string" }, project: { type: "boolean" }, "projects-dir": { type: "string" }, help: { type: "boolean", short: "h" } },
    });
    const { file, stack, help, project, "projects-dir": dir } = values;
    if (file === "" || stack?.trim() === "" || dir === "") throw new Error(t("-f、--stack、--projects-dir には、空でない値を指定してください", "-f, --stack and --projects-dir require a non-empty value"));
    if (project && file !== undefined) throw new Error(t("--project と -f は、一緒に使えません", "--project cannot be used with -f"));
    if (!project && dir !== undefined) throw new Error(t("--projects-dir は、--project と一緒に指定してください", "--projects-dir must be used with --project"));
    if (positionals.length > (project ? 1 : 0)) throw new Error(t(`余分な引数があります: ${positionals.slice(project ? 1 : 0).join(" ")}`, `Unexpected arguments: ${positionals.slice(project ? 1 : 0).join(" ")}`));
    const target: ProjectTarget | undefined = project ? { name: positionals[0], dir } : undefined;
    return { file, stack, help, project: target };
  } catch (e) {
    console.error(`${(e as Error).message}\n${USAGE}`);
    process.exit(2);
  }
}

/** git config の値。無ければ undefined */
function gitConfig(root: string, ...args: string[]): string | undefined {
  try {
    return localGit(root, "config", ...args).replace(/\n$/, "");
  } catch (e) {
    if ((e as { status?: number }).status === 1) return undefined;
    throw new InitError(t(`git の設定を読めません: ${(e as Error).message}`, `Cannot read the git config: ${(e as Error).message}`));
  }
}

/** origin の URL から、owner と name を読み取る。認証情報がある、github.com でない、読み取れないときは止める */
function parseOrigin(url: string): { owner: string; name: string } {
  // 読み取れない URL は、どこまでが認証情報か分からない（パスワードの / などで区切りがずれる）。@ があれば表示しない
  const unreadable = () =>
    new InitError(t(`origin の URL から owner と name を読み取れません${url.includes("@") ? "（認証情報が含まれるかもしれないので、URL は表示しません）" : `: ${printable(url)}`}\ngit remote set-url origin https://github.com/<owner>/<name>.git のように直してください`, `Cannot read owner and name from the origin URL${url.includes("@") ? " (the URL is not shown because it may contain credentials)" : `: ${printable(url)}`}\nFix it, for example with git remote set-url origin https://github.com/<owner>/<name>.git`));
  const credentials = (fixed: string) =>
    new InitError(
      t(`origin の URL に認証情報が含まれているので、設定ファイルは作りません（clone はコンテナから読めます）。\n`, `The origin URL contains credentials, so the config file is not created (the container can read the clone).\n`) +
        t(`git remote set-url origin ${shellQuote(fixed)} で直すか、git の credential helper（gh auth setup-git など）や SSH を使ってください`, `Fix it with git remote set-url origin ${shellQuote(fixed)}, or use a git credential helper (such as gh auth setup-git) or SSH`),
    );
  let host: string;
  let path: string;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw unreadable();
    }
    // 直した URL を案内する前に確かめる。? や # の後にも認証情報がありうる
    if (parsed.search || parsed.hash) throw new InitError(t("origin の URL に ? や # があるので、owner と name を読み取れません。git remote set-url origin で直してください", "The origin URL has ? or #, so owner and name cannot be read. Fix it with git remote set-url origin"));
    // エンコードしていない / があると、ユーザー名やパスワードの一部がホストやパスに見える。それも表示しない
    if (parsed.pathname.includes("@")) throw unreadable();
    // ssh のユーザー名（git@）は、認証情報ではない
    const ssh = parsed.protocol === "ssh:";
    if (parsed.password || (!ssh && parsed.username)) {
      parsed.password = "";
      if (!ssh) parsed.username = "";
      throw credentials(parsed.href);
    }
    host = parsed.hostname;
    path = parsed.pathname;
  } else {
    const secret = /^[^/@:]*:[^/]*@(.*)$/s.exec(url);
    if (secret) throw secret[1]!.includes("@") ? unreadable() : credentials(secret[1]!);
    // scp の形（[user@]host:path）。最初の : より前に / があれば、手元のパス
    const scp = /^(?:[^/@:]+@)?([^/:]+):(.*)$/s.exec(url);
    if (!scp) throw unreadable();
    host = scp[1]!;
    path = scp[2]!;
  }
  if (!host) throw unreadable();
  if (host.toLowerCase() !== "github.com") {
    throw new InitError(
      t(`origin のホストが github.com ではありません（${printable(host)}）。repo.apiBase は推測しないので、設定ファイルは作りません。\n`, `The origin host is not github.com (${printable(host)}). repo.apiBase is not guessed, so the config file is not created.\n`) +
        t(`GitHub Enterprise Server なら、設定ファイルを手で作り、repo に apiBase: https://${printable(host)}/api/v3 を書いてください。\n`, `For GitHub Enterprise Server, create the config file by hand and write apiBase: https://${printable(host)}/api/v3 under repo.\n`) +
        t(`SSH の別名などで実際は github.com なら、apiBase は要りません。設定ファイルを手で作ってください`, `If it is actually github.com (such as through an SSH alias), apiBase is not needed. Create the config file by hand`),
    );
  }
  const parts = path.replace(/^\/+|\/+$/g, "").replace(/\.git$/, "").split("/");
  if (parts.length !== 2 || !parts.every((p) => /^[\w.-]+$/.test(p) && p !== "." && p !== "..")) throw unreadable();
  return { owner: parts[0]!, name: parts[1]! };
}

/** リモートに問い合わせる。手元の origin/HEAD は古いことがあるので使わない */
async function defaultBranch(root: string, ident: { userName: string; userEmail: string }): Promise<string> {
  const fix = t("origin の URL と、このマシンの git の認証（git ls-remote origin で確かめられます）、リモートの既定のブランチの設定を確かめてから、もう一度実行してください", "Check the origin URL, the git authentication of this machine (you can check with git ls-remote origin), and the default branch setting of the remote, then run again");
  let branch: string | undefined;
  try {
    branch = await new GitOps(ident).remoteDefaultBranch(root);
  } catch (e) {
    throw new InitError(t(`既定のブランチをリモートに問い合わせられません: ${printable((e as Error).message)}\n${fix}`, `Cannot ask the remote for the default branch: ${printable((e as Error).message)}\n${fix}`));
  }
  if (branch === undefined) throw new InitError(t(`既定のブランチが分かりません。リモートの HEAD がブランチを指していません。\n${fix}`, `The default branch is unknown. The remote HEAD does not point to a branch.\n${fix}`));
  return branch;
}

interface Values {
  repo: { owner: string; name: string; cloneUrl: string; baseBranch: string };
  runsRoot: string;
  userName?: string;
  userEmail?: string;
  stack?: string;
}

/** 値は JSON の文字列にする。YAML の二重引用符の文字列として、そのまま読める */
function render({ repo, runsRoot, userName, userEmail, stack }: Values): string {
  const q = (s: string) => JSON.stringify(s);
  const git = [
    ...(userName === undefined ? [] : [`  userName: ${q(userName)}`]),
    ...(userEmail === undefined ? [] : [`  userEmail: ${q(userEmail)}`]),
  ];
  return [
    t("# snpa start の設定（snpa init で作成）。コミットしないでください", "# Settings for snpa start (created by snpa init). Do not commit this file"),
    t("repo: # 対象のリポジトリ", "repo: # Target repository"),
    `  owner: ${q(repo.owner)}`,
    `  name: ${q(repo.name)}`,
    t(`  cloneUrl: ${q(repo.cloneUrl)} # clone 元`, `  cloneUrl: ${q(repo.cloneUrl)} # Clone source`),
    t(`  baseBranch: ${q(repo.baseBranch)} # 作業の起点と、PR の宛先`, `  baseBranch: ${q(repo.baseBranch)} # Starting point of the work, and destination of the PR`),
    t("# run の clone と記録の置き場所", "# Where the clones and records of runs are kept"),
    `runsRoot: ${q(runsRoot)}`,
    t("# 停止したときに、回答案を作るコマンド", "# Command that drafts answers when a run stops"),
    "proposer:",
    "  command: [snpa, propose, claude]",
    ...(git.length === 0 ? [] : [t("# コミットの作者", "# Commit author"), "git:", ...git]),
    ...(stack === undefined ? [] : [t("# issue に stack: のラベルが無いときに使うスタック", "# Stack used when an issue has no stack: label"), `defaultStack: ${q(stack)}`]),
    "",
  ].join("\n");
}

/** Git に無視されず、コミットできてしまう場所か。リポジトリの外は false */
function committable(path: string): boolean {
  try {
    localGit(realpathSync(dirname(path)), "check-ignore", "-q", "--", basename(path));
    return false;
  } catch (e) {
    return (e as { status?: number }).status === 1;
  }
}

const exists = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

/** 置き場の下のディレクトリ名にできない名前は止める。. で始まるものは、snpa start --all が無視する */
function checkProjectName(name: string): void {
  const reason = name === "" ? t("空です", "it is empty") : name.includes("/") ? t("/ を含みます", "it contains /") : name.startsWith(".") ? t(". で始まります", "it starts with .") : undefined;
  if (reason) throw new InitError(t(`プロジェクトの名前に使えません（${reason}）: ${printable(JSON.stringify(name))}\nsnpa init --project <名前> で、別の名前を指定してください`, `This cannot be used as a project name (${reason}): ${printable(JSON.stringify(name))}\nSpecify another name with snpa init --project <name>`));
}

/** 対象リポジトリから読み取って、runsRoot 以外の設定の値を作る */
async function readRepository(root: string, stack: string | undefined): Promise<Omit<Values, "runsRoot">> {
  const origin = gitConfig(root, "--get-all", "remote.origin.url")?.split("\n")[0];
  if (!origin) throw new InitError(t("origin がありません。git remote add origin https://github.com/<owner>/<name>.git で追加してから実行してください", "There is no origin. Add it with git remote add origin https://github.com/<owner>/<name>.git and then run again"));
  const { owner, name } = parseOrigin(origin);
  const userName = gitConfig(root, "--get", "user.name") || undefined;
  const userEmail = gitConfig(root, "--get", "user.email") || undefined;
  const baseBranch = await defaultBranch(root, Config.shape.git.parse({ userName, userEmail }));
  return { repo: { owner, name, cloneUrl: origin, baseBranch }, userName, userEmail, stack };
}

/** 親のディレクトリごと作って書く。すでにあれば present() で止める */
function writeNew(path: string, content: string, present: () => InitError): void {
  mkdirSync(dirname(path), { recursive: true });
  try {
    writeFileSync(path, content, { flag: "wx" });
  } catch (e) {
    throw (e as NodeJS.ErrnoException).code === "EEXIST" && existsSync(path) ? present() : e;
  }
}

/** 作った後の案内。next は、設定と前提を点検するコマンド */
function report(path: string, { userName, userEmail, stack }: Omit<Values, "runsRoot">, next: string, note?: string): void {
  console.log(t(`設定を作りました: ${path}`, `Created the config: ${path}`));
  if (note) console.log(note);
  const missing = [...(userName === undefined ? ["user.name"] : []), ...(userEmail === undefined ? ["user.email"] : [])];
  if (missing.length > 0) {
    console.log(t(`git config の ${missing.join(" と ")} が無いので、書いていません（コミットの作者は agent-orchestrator になります）。`, `Not set in git config: ${missing.join(", ")}. Not written to the config (the commit author will be agent-orchestrator).`));
    for (const key of missing) console.log(t(`  git config --global ${key} <値> で設定するか、設定の git.${key === "user.name" ? "userName" : "userEmail"} に書いてください`, `  Set it with git config --global ${key} <value>, or write it in git.${key === "user.name" ? "userName" : "userEmail"} of the config`));
  }
  if (stack === undefined) console.log(t("issue に stack: のラベルを付けないなら、設定に defaultStack: node-pnpm のように書き足してください（一覧は snpa stacks list）", "If you do not add a stack: label to issues, add something like defaultStack: node-pnpm to the config (list them with snpa stacks list)"));
  console.log(t(`次は、設定と前提を点検します: ${next}`, `Next, check the config and prerequisites: ${next}`));
}

function targetRoot(): string {
  try {
    return repositoryRoot(process.cwd());
  } catch (e) {
    throw new InitError(t(`Git のリポジトリを読めません。対象リポジトリの clone の中で実行してください: ${(e as Error).message}`, `Cannot read a Git repository. Run this inside a clone of the target repository: ${(e as Error).message}`));
  }
}

async function create(file: string | undefined, stack: string | undefined): Promise<void> {
  const root = targetRoot();
  const path = file === undefined ? join(root, DEFAULT_CONFIG) : resolve(file);
  const present = () => new InitError(t(`すでにあるので、上書きしません: ${path}\n作り直すなら、このファイルを消してから実行してください`, `It already exists, so it is not overwritten: ${path}\nTo recreate it, delete this file and then run again`));
  if (exists(path)) throw present();
  const tracked = (target: string) =>
    new InitError(t(`${dirname(DEFAULT_CONFIG)} か ${target} が Git に追跡されているので、作りません。git rm -r --cached で追跡から外してから実行してください`, `${dirname(DEFAULT_CONFIG)} or ${target} is tracked by Git, so it is not created. Remove it from tracking with git rm -r --cached and then run again`));
  // どこに作るときも、runsRoot の場所はリポジトリに決めさせない
  if (isRunsRootTracked(root)) throw tracked(RUNS_ROOT);
  // 既定の場所の設定は、追跡されていると、作っても snpa start が読まない
  if (path === join(root, DEFAULT_CONFIG) && isDefaultConfigTracked(root)) throw tracked(DEFAULT_CONFIG);

  const values = await readRepository(root, stack);
  const content = render({ ...values, runsRoot: join(root, RUNS_ROOT) });

  const snpaDir = join(root, dirname(DEFAULT_CONFIG));
  mkdirSync(snpaDir, { recursive: true });
  if (!exists(join(snpaDir, ".gitignore"))) writeFileSync(join(snpaDir, ".gitignore"), "*\n", { flag: "wx" });
  writeNew(path, content, present);

  const note = committable(path) ? t("この場所は Git に無視されません。このファイルはコミットしないでください", "This location is not ignored by Git. Do not commit this file") : undefined;
  report(path, values, `snpa start --check${file === undefined ? "" : ` -f ${shellQuote(file)}`}`, note);
}

/** path が dir 自身か、その下か。シンボリックリンクは解決して比べる */
function isInside(dir: string, path: string): boolean {
  const inner = relative(canonical(dir), canonical(path));
  return inner !== ".." && !inner.startsWith(`..${sep}`) && !isAbsolute(inner);
}

/** snpa start --all の置き場に作る。対象リポジトリの中には何も書かない */
async function createProject({ name: given, dir }: ProjectTarget, stack: string | undefined): Promise<void> {
  if (given !== undefined) checkProjectName(given);
  const root = targetRoot();
  const values = await readRepository(root, stack);
  const name = given ?? values.repo.name;
  checkProjectName(name);

  const projectsDir = resolve(dir ?? defaultProjectsDir());
  const option = dir === undefined ? "" : ` --projects-dir ${shellQuote(projectsDir)}`;
  const projectDir = join(projectsDir, name);
  const path = join(projectDir, "config.yaml");
  const present = () =>
    new InitError(t(`すでにあるので、上書きしません: ${path}\n別の名前を指定してください: snpa init --project <別の名前>${option}`, `It already exists, so it is not overwritten: ${path}\nSpecify another name: snpa init --project <other name>${option}`));
  if (lstatSync(projectDir, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new InitError(t(`プロジェクトがシンボリックリンクなので、作りません（snpa start --all は読みません）: ${projectDir}\n実体のディレクトリにするか、別の名前を指定してください`, `The project is a symbolic link, so it is not created (snpa start --all does not read it): ${projectDir}\nMake it a real directory, or specify another name`));
  }
  if (isInside(root, projectDir)) {
    throw new InitError(t(`作る場所が対象リポジトリの中なので、作りません（設定や run の clone が、コミットに混ざるおそれがあります）: ${projectDir}\n--projects-dir で、対象リポジトリの外の場所を指定してください`, `The location is inside the target repository, so it is not created (the config and run clones could get into commits): ${projectDir}\nSpecify a location outside the target repository with --projects-dir`));
  }
  if (exists(path)) throw present();
  writeNew(path, render({ ...values, runsRoot: join(projectDir, "runs") }), present);

  // 二重起動の検査は runsRoot ごとなので、前の設定との同時の起動は見つけられない
  const old = join(root, DEFAULT_CONFIG);
  const note = exists(old)
    ? t(`このリポジトリには、前の設定もあります: ${old}\n`, `This repository also has the previous config: ${old}\n`) +
      t("同じ issue に二重に着手するおそれがあるので、両方を同時に動かさないでください。前の設定で動かしている snpa start は、先に止めてください\n", "The same issue could be started twice, so do not run both at the same time. Stop the snpa start running with the previous config first\n") +
      t(`前の設定と記録を引き継ぐなら、作った設定を置き換えます（runsRoot が相対パスなら、絶対パスに直してください）: mv ${shellQuote(old)} ${shellQuote(path)}`, `To take over the previous config and records, replace the created config with it (if runsRoot is a relative path, change it to an absolute path): mv ${shellQuote(old)} ${shellQuote(path)}`)
    : undefined;
  report(path, values, `snpa start --all --check${option}`, note);
}

/** 終了コードを返す */
export async function init(argv: string[]): Promise<number> {
  const { file, stack, help, project } = readArgs(argv);
  if (help) {
    console.log(USAGE);
    return 0;
  }
  try {
    await (project ? createProject(project, stack) : create(file, stack));
    return 0;
  } catch (e) {
    console.error(e instanceof InitError ? e.message : t(`設定を作れません: ${printable((e as Error).message)}`, `Cannot create the config: ${printable((e as Error).message)}`));
    return 1;
  }
}
