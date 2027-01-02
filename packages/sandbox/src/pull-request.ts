import { t, type RunRequest } from "@snpa/common";
import type { Finding, Findings } from "./findings.js";
import { RunFailure } from "./flow.js";
import { inertMarkdown } from "./markdown.js";
import { issueTitle } from "./work-tree.js";

/* Draft PR の作成（docs/finalize.md） */

const REQUEST_TIMEOUT_MS = 30_000;
/** GitHub の上限は、題名 256 文字、本文 65,536 文字 */
const TITLE_CHARS = 200;
const SECTION_CHARS = 15_000;
const PLACE_CHARS = 300;
const OMITTED = t("（長いので省略）", "(omitted because it is too long)");

export interface GitHubAccess {
  owner: string;
  repo: string;
  apiBase: string;
  token: string;
}

/** Claude を動かした後に、PR を作れないと分かることがないよう、始める前に呼ぶ */
export function selectGitHub(req: RunRequest, env: NodeJS.ProcessEnv): GitHubAccess {
  const missing = [!req.github && t("request の github", "github in the request"), !env.GITHUB_TOKEN && t("環境変数 GITHUB_TOKEN", "environment variable GITHUB_TOKEN")].filter(Boolean);
  if (missing.length > 0) throw new RunFailure("GITHUB_NOT_CONFIGURED", t(`PR を作るための設定がありません: ${missing.join("、")}`, `Settings needed to create the PR are missing: ${missing.join(", ")}`), false);
  return { ...req.github!, token: env.GITHUB_TOKEN! };
}

/** 承認の前に開いた PR の本文に置く行。承認されたら、この行だけをレビューの結果に置き換える。人が Web で編集すると改行が変わるので、1 行にする */
export const PENDING_LINES = {
  // i18n-ignore: 残した本文を、どちらの言語でも探すための値
  ja: "実装中です。レビューで承認されると、この行がレビューの結果に変わります。<!-- snpa:pending -->",
  en: "Implementation in progress. Once the review approves it, this line is replaced with the review result. <!-- snpa:pending -->",
} as const;

export interface PullRequestInput {
  title: string;
  body: string;
  /** 開いている PR に仮の行（PENDING_LINES）があれば、これに置き換える */
  details?: string;
  branch: string;
  baseBranch: string;
  draft: boolean;
  /** リポジトリが Draft に対応していなければ、普通の PR を作らずに失敗する */
  draftOnly?: boolean;
}

export interface PullRequest {
  number: number;
  url: string;
}

interface GhPull {
  number: number;
  html_url: string;
  head: { ref: string };
  body: string | null;
}

/** 作業ブランチの開いている PR があれば、それを返す。変えるのは仮の行だけ。無ければ作る。 */
export async function ensurePullRequest(gh: GitHubAccess, input: PullRequestInput, signal: AbortSignal, warn: (message: string) => void): Promise<PullRequest & { created: boolean }> {
  const { branch, baseBranch: base, title, body, details, draft, draftOnly } = input;
  const path = `/repos/${encodeURIComponent(gh.owner)}/${encodeURIComponent(gh.repo)}/pulls`;
  const query = new URLSearchParams({ state: "open", head: `${gh.owner}:${branch}` });
  const found = await callGitHub(gh, "GET", `${path}?${query}`, undefined, signal);
  if (!found.ok) throw failure(found);
  const open = (found.json as GhPull[]).find((p) => p.head.ref === branch);
  if (open) {
    const pending = Object.values(PENDING_LINES).find((line) => open.body?.includes(line));
    if (details !== undefined && pending) {
      const filled = await callGitHub(gh, "PATCH", `${path}/${open.number}`, { body: open.body!.replace(pending, () => details) }, signal);
      if (!filled.ok) {
        const e = failure(filled);
        if (e.retryable) throw e;
        warn(t(`PR の本文にレビューの結果を書けません: ${e.message}`, `Cannot write the review result into the PR body: ${e.message}`)); // 実装は PR にあるので、失敗にはしない
      }
    }
    return { number: open.number, url: open.html_url, created: false };
  }

  const create = (asDraft: boolean) => callGitHub(gh, "POST", path, { title, body, head: branch, base, draft: asDraft }, signal);
  let res = await create(draft);
  if (draft && !draftOnly && res.status === 422 && /draft pull requests are not supported/i.test(res.text)) {
    warn(t("リポジトリが Draft に対応していないので、普通の PR を作ります", "The repository does not support drafts, so a regular PR is created"));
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

/** つながらないときは、errorCode の失敗にする。応答があれば、状態によらず返す */
export async function callGitHub(gh: GitHubAccess, method: string, path: string, body: unknown, signal: AbortSignal, errorCode = "PR_FAILED", accept = "application/vnd.github+json"): Promise<Reply> {
  const what = `GitHub ${method} ${path.split("?")[0]}`;
  try {
    const res = await fetch(`${gh.apiBase.replace(/\/$/, "")}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${gh.token}`,
        Accept: accept,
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
    throw new RunFailure(errorCode, t(`${what} に失敗しました: ${message}`, `${what} failed: ${message}`) + (cause instanceof Error ? `: ${cause.message}` : ""), true);
  }
}

function failure(r: Reply): RunFailure {
  const detail = `${r.what} -> ${r.status} ${r.text.slice(0, 1_000)}`;
  if (r.status === 422 && /no commits between/i.test(r.text)) return noChanges(detail);
  // 作った直後は、一覧に出ないことがある。次は見つけて使い回せる
  const exists = r.status === 422 && /pull request already exists/i.test(r.text);
  // fine-grained PAT に Contents が無いと、PR の権限があってもこうなる
  const unreadable = r.status === 422 && /not all refs are readable/i.test(r.text);
  const hint = unreadable ? t("\nGITHUB_TOKEN に、このリポジトリの Contents の読み取り権限を足してください", "\nAdd read permission for Contents of this repository to GITHUB_TOKEN")
    : !r.rateLimited && [401, 403, 404].includes(r.status) ? t("\nGITHUB_TOKEN に、このリポジトリの Pull requests への書き込み権限があるか確かめてください", "\nCheck that GITHUB_TOKEN has write permission for Pull requests of this repository") : "";
  return new RunFailure("PR_FAILED", t(`PR を用意できません: ${detail}${hint}`, `Cannot prepare the PR: ${detail}${hint}`), r.status >= 500 || r.rateLimited || exists);
}

export const noChanges = (detail: string) => new RunFailure("NO_CHANGES", t(`承認されましたが、base との差分がありません: ${detail}`, `Approved, but there is no difference from base: ${detail}`), false);

const pullRequestBody = ({ id }: RunRequest["issue"], details: string) => [id !== undefined && `Closes #${id}`, details].filter(Boolean).join("\n\n") + "\n";

/** 承認の前に開く PR の題名と本文 */
export const earlyPullRequestText = (issue: RunRequest["issue"]): Pick<PullRequestInput, "title" | "body"> => ({
  title: issueTitle(issue, TITLE_CHARS),
  body: pullRequestBody(issue, t(PENDING_LINES.ja, PENDING_LINES.en)),
});

export function pullRequestText(issue: RunRequest["issue"], review: Findings): Pick<PullRequestInput, "title" | "body" | "details"> {
  const should = review.findings.filter((f) => f.severity === "should");
  const summary = fit(review.summary, SECTION_CHARS);
  const details = [
    `## ${t("レビューの要約", "Review summary")}\n${summary.text || t("（なし）", "(none)")}${summary.cut ? `\n\n${OMITTED}` : ""}`,
    should.length > 0 && `## ${t(`直すかを人が決める指摘（${should.length} 件）`, `Findings for a human to decide on (${should.length})`)}\n\n${findingList(should)}`,
  ].filter(Boolean).join("\n\n");
  return { title: issueTitle(issue, TITLE_CHARS), body: pullRequestBody(issue, details), details };
}

/** 全体が上限を超える分は、途中で切るか載せない */
function findingList(findings: Finding[]): string {
  const blocks: string[] = [];
  let rest = SECTION_CHARS;
  let cut = false;
  for (const [i, f] of findings.entries()) {
    if (cut || rest <= 0) {
      cut = true;
      break;
    }
    const heading = `### ${i + 1}. ${place(f)}`.trimEnd();
    const problem = fit(f.problem, rest - heading.length);
    const suggestion = fit(f.suggestion, rest - heading.length - problem.text.length);
    cut = problem.cut || suggestion.cut;
    // コードブロックや箇条書きは、行頭から始めないと形が変わる
    const label = BLOCK_START.test(suggestion.text) ? t("**案**:\n\n", "**Suggestion**:\n\n") : t("**案**: ", "**Suggestion**: ");
    const block = [[heading, problem.text].filter(Boolean).join("\n"), suggestion.text && label + suggestion.text].filter(Boolean).join("\n\n");
    blocks.push(block);
    rest -= block.length;
  }
  return [...blocks, cut && OMITTED].filter(Boolean).join("\n\n");
}

const BLOCK_START = /^(?:\s|[-+*](?:\s|$)|>|\d{1,9}[.)](?:\s|$)|`{3}|~{3}|[-*_](?:\s*[-*_]){2,}\s*$|\\[=|:-])/;

/** ファイル名も AI の文なので、インラインコードにする */
function place({ file, line }: Finding): string {
  const name = file.replace(/\s+/g, " ").trim();
  if (!name) return "";
  const text = `${name.slice(0, PLACE_CHARS)}${name.length > PLACE_CHARS ? "…" : ""}${line ? `:${line}` : ""}`;
  const fence = "`".repeat(Math.max(0, ...[...text.matchAll(/`+/g)].map((m) => m[0].length)) + 1);
  const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}

/** 働かない形にした文を、max 文字に収める。元の文を切ってから変換するので、途中で切れても形は崩れない */
function fit(source: string, max: number): { text: string; cut: boolean } {
  // 先頭の行の字下げは、コードブロックの指定なので残す
  const body = source.replace(/^(?:[ \t]*\r?\n)+/, "").trimEnd();
  let length = Math.min(body.length, Math.max(0, max));
  let text = inertMarkdown(body.slice(0, length));
  while (text.length > max && length > 0) {
    length = Math.floor((length * Math.max(0, max)) / text.length);
    text = inertMarkdown(body.slice(0, length));
  }
  return { text, cut: length < body.length };
}
