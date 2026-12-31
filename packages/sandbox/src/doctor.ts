import { execFileSync } from "node:child_process";
import { realpathSync, statfsSync } from "node:fs";
import { launchedByShim, shimNote } from "@snpa/common";
import { selectAuth } from "./auth.js";
import { docker, isSupportedDocker, MIN_DOCKER } from "./docker.js";
import { composerEnvNames, composerProblems } from "./composer-auth.js";
import { tokenProblem } from "./registries.js";
import { describeStackErrors, listStacks, loadStack, originLabel, stackEnvProblems } from "./stack.js";
import { resolveIdent } from "./work-tree.js";

export interface Check {
  /** ng があれば run は動かない。warn は動くが、確かめたほうがよい */
  level: "ok" | "warn" | "ng";
  name: string;
  /** 状態と、ok でなければ直し方 */
  detail: string;
}

export interface DoctorOptions {
  /** 利用者のスタックの置き場。省略時は ~/.snpa/stacks */
  stacksDir?: string;
  /** 省略時はすべてのスタック */
  stack?: string;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
}

const MIN_NODE = 22;
const MIN_FREE_GB = 10;
const ok = (name: string, detail: string): Check => ({ level: "ok", name, detail });
const warn = (name: string, detail: string): Check => ({ level: "warn", name, detail });
const ng = (name: string, detail: string): Check => ({ level: "ng", name, detail });

/** sandbox を動かすための前提を点検する。何も変更しない。 */
export async function diagnose(opts: DoctorOptions): Promise<Check[]> {
  const env = opts.env ?? process.env;
  const [dockerCheck, auth, ident] = await Promise.all([checkDocker(), checkAuth(env, opts.fetch ?? fetch), checkIdent(env)]);
  return [checkNode(), checkUser(), checkGit(), ident, dockerCheck, auth, checkGitHub(env), checkDisk(), ...(await checkStacks(opts, dockerCheck.level === "ok")), ...checkCredentials(opts, env)];
}

function checkNode(): Check {
  const name = "Node.js";
  if (Number(process.versions.node.split(".")[0]) < MIN_NODE) return ng(name, `${process.version} です。${MIN_NODE} 以上にしてください`);
  if (launchedByShim()) {
    return warn(name, `${shimNote(process.argv[1]!)}。設定の sandbox.cli に node を書いている場合は、そこにも同じ node と入口の絶対パスを使ってください（sandbox.cli は省略もできます）`);
  }
  return ok(name, `${process.version}（${process.execPath}）。CLI の場所は ${realpathSync(process.argv[1]!)}`);
}

function checkUser(): Check {
  const uid = process.getuid?.();
  return uid === 0 ? ng("ユーザー", "root です。Claude CLI が自動実行を拒否するので、一般ユーザーで動かしてください") : ok("ユーザー", `UID ${uid}`);
}

function checkGit(): Check {
  try {
    return ok("git", execFileSync("git", ["--version"], { encoding: "utf8" }).trim());
  } catch (e) {
    return ng("git", `起動できません。インストールしてください: ${(e as Error).message}`);
  }
}

/** オーケストレーターは環境変数で渡すので、ここで無くても NG にはしない */
async function checkIdent(env: NodeJS.ProcessEnv): Promise<Check> {
  const name = "git の名前";
  try {
    const ident = await resolveIdent(process.cwd(), env);
    return ok(name, `${ident.name} <${ident.email}>`);
  } catch (e) {
    return warn(name, `${(e as Error).message}（オーケストレーターから動かすだけなら不要です）`);
  }
}

/** 有無だけを見る。必要な権限はリポジトリによって違い、ここでは対象が分からない。 */
function checkGitHub(env: NodeJS.ProcessEnv): Check {
  const name = "GitHub の認証";
  return env.GITHUB_TOKEN
    ? ok(name, "GITHUB_TOKEN があります（有効か、権限が足りるかは確かめていません）")
    : ng(name, "PR の作成に使う GITHUB_TOKEN がありません。gh を使っているなら、export GITHUB_TOKEN=$(gh auth token) で設定できます");
}

async function checkDocker(): Promise<Check> {
  const name = "Docker";
  try {
    const r = await docker(["version", "--format", "{{.Server.Version}} {{.Server.Os}}/{{.Server.Arch}}"], { signal: AbortSignal.timeout(15_000) });
    if (r.code !== 0) return ng(name, `接続できません。Docker を起動してください: ${r.tail.trim()}`);
    return isSupportedDocker(r.stdout) ? ok(name, r.stdout) : ng(name, `${r.stdout} では外への通信を制限できません。${MIN_DOCKER} 以上にしてください`);
  } catch (e) {
    return ng(name, (e as Error).name === "AbortError" ? "応答がありません。Docker を再起動してください" : (e as Error).message);
  }
}

/** Claude の認証情報を点検する。値は表示しない。 */
async function checkAuth(env: NodeJS.ProcessEnv, f: typeof fetch): Promise<Check> {
  const name = "Claude の認証";
  const selected = selectAuth(env);
  if (!selected) {
    return ng(name, "CLAUDE_CODE_OAUTH_TOKEN（サブスクリプション。`claude setup-token` で作る）か ANTHROPIC_API_KEY（従量課金）を、オーケストレーターを起動する環境に設定してください");
  }
  const key = env[selected]!;
  if (!/^[\x21-\x7e]+$/.test(key)) return ng(name, `${selected} に空白・改行・全角文字が混ざっています`);
  if (selected === "CLAUDE_CODE_OAUTH_TOKEN") {
    // 有効かどうかを料金や利用枠を使わずに確かめる、公開された方法が無い
    const both = env.ANTHROPIC_API_KEY ? "。ANTHROPIC_API_KEY もありますが、使いません" : "";
    return ok(name, `サブスクリプションのトークンを使います（有効かは確かめていません。期限は作成から 1 年）${both}`);
  }
  return checkApiKey(name, key, f);
}

/** モデルの一覧で、キーが有効か確かめる（トークンを使わないので、料金はかからない）。 */
async function checkApiKey(name: string, key: string, f: typeof fetch): Promise<Check> {
  let status: number;
  try {
    const res = await f("https://api.anthropic.com/v1/models?limit=1", {
      headers: { "x-api-key": key, "anthropic-version": "2023-06-01" },
      redirect: "error", // キーを別の宛先に送らない
      signal: AbortSignal.timeout(10_000),
    });
    status = res.status;
    await res.body?.cancel();
  } catch (e) {
    return warn(name, `API キーは設定されていますが、有効か確かめられません（api.anthropic.com につながらない）: ${(e as Error).message}`);
  }
  if (status === 200) return ok(name, "API キーを使います（従量課金）。キーは有効です（残高と上限額は確かめていません）");
  if (status === 401 || status === 403) return ng(name, `API キーが使えません（HTTP ${status}）。無効か、権限がありません。\`claude setup-token\` のトークンなら、CLAUDE_CODE_OAUTH_TOKEN に設定してください`);
  return warn(name, `API キーは設定されていますが、有効か確かめられません（HTTP ${status}）`);
}

function checkDisk(): Check {
  const name = "ディスク";
  const { bavail, bsize } = statfsSync(process.cwd());
  const gb = Math.floor((bavail * bsize) / 1024 ** 3);
  const detail = `空き ${gb} GB（今のディレクトリ。Docker の中は別に上限があることがあります）`;
  return gb < MIN_FREE_GB ? warn(name, `${detail}。イメージと依存に数 GB 使います`) : ok(name, detail);
}

async function checkStacks({ stacksDir, stack }: DoctorOptions, dockerOk: boolean): Promise<Check[]> {
  let names: string[];
  try {
    names = stack === undefined ? listStacks(stacksDir).map((s) => s.name) : [stack];
  } catch (e) {
    return [ng("スタック", (e as Error).message)];
  }
  return Promise.all(
    names.map(async (n) => {
      const name = `スタック ${n}`;
      const r = loadStack(stacksDir, n);
      if (!r.ok) return ng(name, describeStackErrors(r));
      const images = [...new Set([r.stack.image, ...Object.values(r.stack.services).map((s) => s.image)])];
      const label = originLabel(r.source);
      if (!dockerOk) return warn(name, `${label}: 定義は正しいです。イメージは、Docker につながらないため確かめていません: ${images.join("、")}`);
      const details = await Promise.all(images.map(async (image) => {
        const local = (await docker(["image", "inspect", "--format", "{{.Id}}", image])).code === 0;
        return `${image}${local ? "" : "（手元に無いので、最初の run で取得します）"}`;
      }));
      return ok(name, `${label}: ${details.join("、")}`);
    }),
  );
}

/** 環境変数とスタックの env の値の形だけを見る。レジストリや GitHub には問い合わせない */
function checkCredentials({ stacksDir, stack }: DoctorOptions, env: NodeJS.ProcessEnv): Check[] {
  let names: string[];
  try {
    names = stack === undefined ? listStacks(stacksDir).map((s) => s.name) : [stack];
  } catch {
    return []; // 理由は checkStacks が示す
  }
  const unverified = "（有効か、権限が足りるかは確かめていません）";
  return names.flatMap((n) => {
    const r = loadStack(stacksDir, n);
    if (!r.ok) return [];
    const registries = [...new Set(r.stack.registries.map((x) => x.tokenEnv))].map((tokenEnv) => {
      const name = `スタック ${n} のレジストリのトークン`;
      const problem = tokenProblem(env, tokenEnv);
      return problem ? ng(name, problem) : ok(name, `${tokenEnv} があります${unverified}`);
    });
    const composer = r.stack.composerAuth.map((a) => {
      const name = `スタック ${n} の Composer の認証情報`;
      const problems = composerProblems(env, a);
      return problems.length ? ng(name, problems.join("\n")) : ok(name, `${composerEnvNames(a).join("、")} があります${unverified}`);
    });
    const stackEnv = stackEnvProblems(r.stack, env).map((problem) => ng(`スタック ${n} の env`, problem));
    return [...registries, ...composer, ...stackEnv];
  });
}
