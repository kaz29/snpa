import { existsSync, lstatSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { shellQuote } from "@snpa/common";
import { DEFAULT_CONFIG, isDefaultConfigTracked, isRunsRootTracked, localGit, printable, repositoryRoot, RUNS_ROOT } from "./default-config.js";
import { Config } from "./orchestrator/config.js";
import { GitOps } from "./orchestrator/git.js";

const USAGE = `usage: snpa init [-f <path>] [--stack <name>]
  対象リポジトリの中で実行し、設定ファイルを作る
  -f, --file <path>   作る場所（既定はリポジトリの直下の ${DEFAULT_CONFIG}）
      --stack <name>  defaultStack に書くスタック`;

/** 理由と直し方を示して止める。message はそのまま利用者に見せる */
class InitError extends Error {}

function readArgs(args: string[]) {
  try {
    const { values } = parseArgs({ args, options: { file: { type: "string", short: "f" }, stack: { type: "string" }, help: { type: "boolean", short: "h" } } });
    if (values.file === "" || values.stack?.trim() === "") throw new Error("-f と --stack には、空でない値を指定してください");
    return values;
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
    throw new InitError(`git の設定を読めません: ${(e as Error).message}`);
  }
}

/** origin の URL から、owner と name を読み取る。認証情報がある、github.com でない、読み取れないときは止める */
function parseOrigin(url: string): { owner: string; name: string } {
  // 読み取れない URL は、どこまでが認証情報か分からない（パスワードの / などで区切りがずれる）。@ があれば表示しない
  const unreadable = () =>
    new InitError(`origin の URL から owner と name を読み取れません${url.includes("@") ? "（認証情報が含まれるかもしれないので、URL は表示しません）" : `: ${printable(url)}`}\ngit remote set-url origin https://github.com/<owner>/<name>.git のように直してください`);
  const credentials = (fixed: string) =>
    new InitError(
      `origin の URL に認証情報が含まれているので、設定ファイルは作りません（clone はコンテナから読めます）。\n` +
        `git remote set-url origin ${shellQuote(fixed)} で直すか、git の credential helper（gh auth setup-git など）や SSH を使ってください`,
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
    if (parsed.search || parsed.hash) throw new InitError("origin の URL に ? や # があるので、owner と name を読み取れません。git remote set-url origin で直してください");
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
      `origin のホストが github.com ではありません（${printable(host)}）。repo.apiBase は推測しないので、設定ファイルは作りません。\n` +
        `GitHub Enterprise Server なら、設定ファイルを手で作り、repo に apiBase: https://${printable(host)}/api/v3 を書いてください。\n` +
        `SSH の別名などで実際は github.com なら、apiBase は要りません。設定ファイルを手で作ってください`,
    );
  }
  const parts = path.replace(/^\/+|\/+$/g, "").replace(/\.git$/, "").split("/");
  if (parts.length !== 2 || !parts.every((p) => /^[\w.-]+$/.test(p) && p !== "." && p !== "..")) throw unreadable();
  return { owner: parts[0]!, name: parts[1]! };
}

/** リモートに問い合わせる。手元の origin/HEAD は古いことがあるので使わない */
async function defaultBranch(root: string, ident: { userName: string; userEmail: string }): Promise<string> {
  const fix = "origin の URL と、このマシンの git の認証（git ls-remote origin で確かめられます）、リモートの既定のブランチの設定を確かめてから、もう一度実行してください";
  let branch: string | undefined;
  try {
    branch = await new GitOps(ident).remoteDefaultBranch(root);
  } catch (e) {
    throw new InitError(`既定のブランチをリモートに問い合わせられません: ${printable((e as Error).message)}\n${fix}`);
  }
  if (branch === undefined) throw new InitError(`既定のブランチが分かりません。リモートの HEAD がブランチを指していません。\n${fix}`);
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
    "# snpa start の設定（snpa init で作成）。コミットしないでください",
    "repo: # 対象のリポジトリ",
    `  owner: ${q(repo.owner)}`,
    `  name: ${q(repo.name)}`,
    `  cloneUrl: ${q(repo.cloneUrl)} # clone 元`,
    `  baseBranch: ${q(repo.baseBranch)} # 作業の起点と、PR の宛先`,
    "# run の clone と記録の置き場所",
    `runsRoot: ${q(runsRoot)}`,
    "# 停止したときに、回答案を作るコマンド",
    "proposer:",
    "  command: [snpa, propose, claude]",
    ...(git.length === 0 ? [] : ["# コミットの作者", "git:", ...git]),
    ...(stack === undefined ? [] : ["# issue に stack: のラベルが無いときに使うスタック", `defaultStack: ${q(stack)}`]),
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

async function create(file: string | undefined, stack: string | undefined): Promise<void> {
  let root: string;
  try {
    root = repositoryRoot(process.cwd());
  } catch (e) {
    throw new InitError(`Git のリポジトリを読めません。対象リポジトリの clone の中で実行してください: ${(e as Error).message}`);
  }
  const path = file === undefined ? join(root, DEFAULT_CONFIG) : resolve(file);
  const present = () => new InitError(`すでにあるので、上書きしません: ${path}\n作り直すなら、このファイルを消してから実行してください`);
  if (exists(path)) throw present();
  const tracked = (target: string) =>
    new InitError(`${dirname(DEFAULT_CONFIG)} か ${target} が Git に追跡されているので、作りません。git rm -r --cached で追跡から外してから実行してください`);
  // どこに作るときも、runsRoot の場所はリポジトリに決めさせない
  if (isRunsRootTracked(root)) throw tracked(RUNS_ROOT);
  // 既定の場所の設定は、追跡されていると、作っても snpa start が読まない
  if (path === join(root, DEFAULT_CONFIG) && isDefaultConfigTracked(root)) throw tracked(DEFAULT_CONFIG);

  const origin = gitConfig(root, "--get-all", "remote.origin.url")?.split("\n")[0];
  if (!origin) throw new InitError("origin がありません。git remote add origin https://github.com/<owner>/<name>.git で追加してから実行してください");
  const { owner, name } = parseOrigin(origin);
  const userName = gitConfig(root, "--get", "user.name") || undefined;
  const userEmail = gitConfig(root, "--get", "user.email") || undefined;
  const baseBranch = await defaultBranch(root, Config.shape.git.parse({ userName, userEmail }));
  const content = render({ repo: { owner, name, cloneUrl: origin, baseBranch }, runsRoot: join(root, RUNS_ROOT), userName, userEmail, stack });

  const snpaDir = join(root, dirname(DEFAULT_CONFIG));
  mkdirSync(snpaDir, { recursive: true });
  if (!exists(join(snpaDir, ".gitignore"))) writeFileSync(join(snpaDir, ".gitignore"), "*\n", { flag: "wx" });
  mkdirSync(dirname(path), { recursive: true });
  try {
    writeFileSync(path, content, { flag: "wx" });
  } catch (e) {
    throw (e as NodeJS.ErrnoException).code === "EEXIST" && existsSync(path) ? present() : e;
  }

  console.log(`設定を作りました: ${path}`);
  if (committable(path)) console.log("この場所は Git に無視されません。このファイルはコミットしないでください");
  const missing = [...(userName === undefined ? ["user.name"] : []), ...(userEmail === undefined ? ["user.email"] : [])];
  if (missing.length > 0) {
    console.log(`git config の ${missing.join(" と ")} が無いので、書いていません（コミットの作者は agent-orchestrator になります）。`);
    for (const key of missing) console.log(`  git config --global ${key} <値> で設定するか、設定の git.${key === "user.name" ? "userName" : "userEmail"} に書いてください`);
  }
  if (stack === undefined) console.log("issue に stack: のラベルを付けないなら、設定に defaultStack: node-pnpm のように書き足してください（一覧は snpa stacks list）");
  console.log(`次は、設定と前提を点検します: snpa start --check${file === undefined ? "" : ` -f ${shellQuote(file)}`}`);
}

/** 終了コードを返す */
export async function init(argv: string[]): Promise<number> {
  const { file, stack, help } = readArgs(argv);
  if (help) {
    console.log(USAGE);
    return 0;
  }
  try {
    await create(file, stack);
    return 0;
  } catch (e) {
    console.error(e instanceof InitError ? e.message : `設定を作れません: ${printable((e as Error).message)}`);
    return 1;
  }
}
