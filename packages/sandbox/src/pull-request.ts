import type { RunRequest } from "@snpa/common";
import type { Finding, Findings } from "./findings.js";
import { RunFailure } from "./flow.js";
import { issueTitle } from "./work-tree.js";

/* Draft PR の作成（docs/finalize.md） */

const REQUEST_TIMEOUT_MS = 30_000;
/** GitHub の上限は、題名 256 文字、本文 65,536 文字 */
const TITLE_CHARS = 200;
const SECTION_CHARS = 15_000;

export interface GitHubAccess {
  owner: string;
  repo: string;
  apiBase: string;
  token: string;
}

/** Claude を動かした後に、PR を作れないと分かることがないよう、始める前に呼ぶ */
export function selectGitHub(req: RunRequest, env: NodeJS.ProcessEnv): GitHubAccess {
  const missing = [!req.github && "request の github", !env.GITHUB_TOKEN && "環境変数 GITHUB_TOKEN"].filter(Boolean);
  if (missing.length > 0) throw new RunFailure("GITHUB_NOT_CONFIGURED", `PR を作るための設定がありません: ${missing.join("、")}`, false);
  return { ...req.github!, token: env.GITHUB_TOKEN! };
}

export interface PullRequestInput {
  title: string;
  body: string;
  branch: string;
  baseBranch: string;
  draft: boolean;
}

export interface PullRequest {
  number: number;
  url: string;
}

interface GhPull {
  number: number;
  html_url: string;
  head: { ref: string };
}

/** 作業ブランチの開いている PR があれば、内容を変えずにそれを返す。無ければ作る。 */
export async function ensurePullRequest(gh: GitHubAccess, input: PullRequestInput, signal: AbortSignal, warn: (message: string) => void): Promise<PullRequest & { created: boolean }> {
  const { branch, baseBranch: base, title, body, draft } = input;
  const path = `/repos/${encodeURIComponent(gh.owner)}/${encodeURIComponent(gh.repo)}/pulls`;
  const query = new URLSearchParams({ state: "open", head: `${gh.owner}:${branch}` });
  const found = await call(gh, "GET", `${path}?${query}`, undefined, signal);
  if (!found.ok) throw failure(found);
  const open = (found.json as GhPull[]).find((p) => p.head.ref === branch);
  if (open) return { number: open.number, url: open.html_url, created: false };

  const create = (asDraft: boolean) => call(gh, "POST", path, { title, body, head: branch, base, draft: asDraft }, signal);
  let res = await create(draft);
  if (draft && res.status === 422 && /draft pull requests are not supported/i.test(res.text)) {
    warn("リポジトリが Draft に対応していないので、普通の PR を作ります");
    res = await create(false);
  }
  if (!res.ok) throw failure(res);
  const { number, html_url: url } = res.json as GhPull;
  return { number, url, created: true };
}

interface Reply {
  what: string;
  ok: boolean;
  status: number;
  text: string;
  json: unknown;
  rateLimited: boolean;
}

async function call(gh: GitHubAccess, method: string, path: string, body: unknown, signal: AbortSignal): Promise<Reply> {
  const what = `GitHub ${method} ${path.split("?")[0]}`;
  try {
    const res = await fetch(`${gh.apiBase.replace(/\/$/, "")}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${gh.token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
    });
    const text = await res.text();
    // 403 は、権限が無いときのほか、回数の制限でも返る
    const rateLimited = res.status === 429 || (res.status === 403 && (res.headers.has("retry-after") || res.headers.get("x-ratelimit-remaining") === "0"));
    return { what, ok: res.ok, status: res.status, text, json: res.ok ? JSON.parse(text) : null, rateLimited };
  } catch (e) {
    signal.throwIfAborted();
    const { message, cause } = e as Error;
    throw new RunFailure("PR_FAILED", `${what} に失敗しました: ${message}${cause instanceof Error ? `: ${cause.message}` : ""}`, true);
  }
}

function failure(r: Reply): RunFailure {
  const detail = `${r.what} -> ${r.status} ${r.text.slice(0, 1_000)}`;
  if (r.status === 422 && /no commits between/i.test(r.text)) return noChanges(detail);
  // 作った直後は、一覧に出ないことがある。次は見つけて使い回せる
  const exists = r.status === 422 && /pull request already exists/i.test(r.text);
  // fine-grained PAT に Contents が無いと、PR の権限があってもこうなる
  const unreadable = r.status === 422 && /not all refs are readable/i.test(r.text);
  const hint = unreadable ? "\nGITHUB_TOKEN に、このリポジトリの Contents の読み取り権限を足してください" : !r.rateLimited && [401, 403, 404].includes(r.status) ? "\nGITHUB_TOKEN に、このリポジトリの Pull requests への書き込み権限があるか確かめてください" : "";
  return new RunFailure("PR_FAILED", `PR を用意できません: ${detail}${hint}`, r.status >= 500 || r.rateLimited || exists);
}

export const noChanges = (detail: string) => new RunFailure("NO_CHANGES", `承認されましたが、base との差分がありません: ${detail}`, false);

export function pullRequestText(issue: RunRequest["issue"], review: Findings, commits: string): Pick<PullRequestInput, "title" | "body"> {
  const should = review.findings.filter((f) => f.severity === "should");
  const sections = [
    issue.id !== undefined && `Closes #${issue.id}`,
    `## レビューの要約\n${codeBlock(review.summary)}`,
    should.length > 0 && `## 直すかを人が決める指摘\n${codeBlock(should.map(line).join("\n"))}`,
    `## コミット\n${codeBlock(commits)}`,
  ];
  return { title: issueTitle(issue, TITLE_CHARS), body: sections.filter(Boolean).join("\n\n") + "\n" };
}

const line = (f: Finding) => `- ${f.file ? `${f.file}${f.line ? `:${f.line}` : ""}: ` : ""}${f.problem}${f.suggestion ? `\n  案: ${f.suggestion}` : ""}`;

/** AI が書いた文で、人への通知や、別の issue を閉じることが起きないようにする。中の ` では閉じられない長さで囲む。 */
function codeBlock(text: string): string {
  const body = text.trim();
  const shown = body.length > SECTION_CHARS ? `${body.slice(0, SECTION_CHARS)}\n（長いので省略）` : body;
  const longest = Math.max(2, ...[...shown.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = "`".repeat(longest + 1);
  return `${fence}text\n${shown || "（なし）"}\n${fence}`;
}
