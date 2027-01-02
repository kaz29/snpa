import { plainText, t } from "@snpa/common";
import { TrackerPermissionError, type Comment, type Issue, type IssueBody, type Tracker } from "../orchestrator/ports.js";

interface GhIssue {
  number: number;
  title: string;
  body: string | null;
  body_html?: string | null;
  html_url: string;
  state: "open" | "closed";
  closed_at?: string | null;
  labels: (string | { name?: string })[];
  pull_request?: unknown;
}
interface GhComment {
  id: number;
  body: string;
  user: { login: string } | null;
  html_url: string;
}
interface GhEvent {
  event: string;
  label?: { name: string };
  created_at: string;
}

/** これより小さい時計のずれは補正しない（Date ヘッダーは秒単位なので、補正するとかえって誤差が増える） */
const CLOCK_SKEW_MIN_MS = 5_000;

/** rate limit の待ち。同じトークンと apiBase を使う tracker の間で共有する */
export interface RateLimit {
  /** rate limit のため、この時刻までは要求を送らない。送り続けると、制限が延びることがある */
  limitedUntil: number;
}

export interface GitHubOptions {
  owner: string;
  repo: string;
  token: string;
  apiBase?: string; // GHES の場合に指定
  fetch?: typeof fetch; // テスト用
  now?: () => number; // テスト用
  rateLimit?: RateLimit; // 省略すれば、この tracker だけで持つ
}

/** 待つ時刻が示されない rate limit（secondary rate limit）で待つ時間。GitHub は 1 分以上を求めている */
const RATE_LIMIT_DEFAULT_MS = 60_000;
/** GitHub の枠は 1 時間ごとに戻る。応答の時刻がおかしくても、これより長くは待たない */
const RATE_LIMIT_MAX_MS = 60 * 60_000;

/** 要求 1 回の上限（本文を読み終えるまで）。応答が無いと fetch は数分待ち、その間このプロジェクトの処理が止まる */
const REQUEST_TIMEOUT_MS = 30_000;

/** 本文まで読み終えた応答 */
interface Reply {
  ok: boolean;
  status: number;
  headers: Headers;
  text: string;
}

/** GitHub Issues を Tracker として使うアダプタ（REST API。REST でできないことは GraphQL）。 */
export class GitHubTracker implements Tracker {
  private readonly base: string;
  private readonly graphqlUrl: string;
  private readonly f: typeof fetch;
  private readonly now: () => number;
  private readonly limit: RateLimit;

  constructor(private readonly o: GitHubOptions) {
    const api = (o.apiBase ?? "https://api.github.com").replace(/\/$/, "");
    this.base = `${api}/repos/${o.owner}/${o.repo}`;
    this.graphqlUrl = `${api.replace(/\/v3$/, "")}/graphql`; // GHES では、REST が /api/v3、GraphQL が /api/graphql
    this.f = o.fetch ?? fetch;
    this.now = o.now ?? Date.now;
    this.limit = o.rateLimit ?? { limitedUntil: 0 };
  }

  private async send(method: string, url: string, body?: unknown, accept = "application/vnd.github+json"): Promise<Reply> {
    if (this.now() < this.limit.limitedUntil) {
      throw new Error(t(`GitHub の rate limit に達したため、${new Date(this.limit.limitedUntil).toISOString()} まで要求を送りません（${method} ${url}）`, `Reached the GitHub rate limit, so no requests are sent until ${new Date(this.limit.limitedUntil).toISOString()} (${method} ${url})`));
    }
    const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    let res: Reply;
    try {
      const raw = await this.f(url, {
        method,
        headers: {
          Authorization: `Bearer ${this.o.token}`,
          Accept: accept,
          "X-GitHub-Api-Version": "2022-11-28",
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal,
      });
      res = { ok: raw.ok, status: raw.status, headers: raw.headers, text: await raw.text() };
    } catch (e) {
      if (!signal.aborted) throw e;
      throw new Error(t(`GitHub への要求が ${REQUEST_TIMEOUT_MS / 1000} 秒で終わりませんでした（${method} ${url}）`, `The request to GitHub did not finish within ${REQUEST_TIMEOUT_MS / 1000} seconds (${method} ${url})`), { cause: e });
    }
    if (res.status === 403 || res.status === 429) {
      const wait = rateLimitWait(res.headers, res.status, res.text, this.now());
      if (wait !== null) this.limit.limitedUntil = this.now() + wait;
    }
    return res;
  }

  /** 失敗した応答のエラー。rate limit ではない 403 は、権限の不足として区別する */
  private failure({ status, headers, text }: Reply, what: string): Error {
    const denied = status === 403 && rateLimitWait(headers, status, text, this.now()) === null;
    return new (denied ? TrackerPermissionError : Error)(`GitHub ${what} -> ${status} ${text}`);
  }

  private async req<T>(method: string, path: string, body?: unknown, okStatuses: number[] = [], accept?: string): Promise<T | null> {
    const res = await this.send(method, `${this.base}${path}`, body, accept);
    if (okStatuses.includes(res.status)) return null;
    if (!res.ok) throw this.failure(res, `${method} ${path}`);
    return res.status === 204 ? null : (JSON.parse(res.text) as T);
  }

  /**
   * GET の一覧を Link ヘッダー（rel="next"）を辿って全ページ取得する。
   * 途中で打ち切ると古い順の一覧では最新の要素を取りこぼすため、上限を超えたら例外にする（黙って一部を返さない）。
   */
  private async getAll<T>(path: string, onResponse?: (res: Reply) => void, maxPages = 100): Promise<T[]> {
    const out: T[] = [];
    let url: string | null = `${this.base}${path}`;
    for (let page = 0; url; page++) {
      if (page >= maxPages) throw new Error(t(`GitHub GET ${path} -> ${maxPages} ページを超えました`, `GitHub GET ${path} -> exceeded ${maxPages} pages`));
      const res = await this.send("GET", url);
      if (!res.ok) throw this.failure(res, `GET ${url}`);
      onResponse?.(res);
      out.push(...(JSON.parse(res.text) as T[]));
      url = nextLink(res.headers.get("link"));
      // トークンを付けて送るため、API と同じオリジン以外には辿らない
      if (url && new URL(url).origin !== new URL(this.base).origin) throw new Error(t(`GitHub GET ${path} -> 想定外のページURL: ${url}`, `GitHub GET ${path} -> unexpected page URL: ${url}`));
    }
    return out;
  }

  /** GraphQL は、失敗しても 200 で返し、errors に理由を入れる。権限の不足も 200 で返ることがある */
  private async graphqlData<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    const res = await this.send("POST", this.graphqlUrl, { query, variables });
    if (!res.ok) throw this.failure(res, "GraphQL");
    const json = JSON.parse(res.text) as { data?: T | null; errors?: { type?: string; message: string }[] };
    if (json.errors?.length) {
      const denied = json.errors.some((e) => e.type === "FORBIDDEN" || e.type === "INSUFFICIENT_SCOPES");
      throw new (denied ? TrackerPermissionError : Error)(`GitHub GraphQL -> ${json.errors.map((e) => e.message).join("; ")}`);
    }
    if (!json.data) throw new Error(t("GitHub GraphQL -> 応答に data がありません", "GitHub GraphQL -> the response has no data"));
    return json.data;
  }

  /** 対象のリポジトリを読む query */
  private async graphql<T>(selection: string, variables: Record<string, unknown> = {}, params = ""): Promise<T> {
    const { owner, repo } = this.o;
    const query = `query($owner:String!,$repo:String!${params}){repository(owner:$owner,name:$repo){${selection}}}`;
    const data = await this.graphqlData<{ repository?: T | null }>(query, { owner, repo, ...variables });
    if (!data.repository) throw new Error(t("GitHub GraphQL -> リポジトリを読めません", "GitHub GraphQL -> cannot read the repository"));
    return data.repository;
  }

  /** GraphQL を使えるか試す。使えなければ例外。 */
  async readGraphql(): Promise<void> {
    await this.graphql("id");
  }

  /** 本文の編集時刻は REST では取れない。時刻だけを別に読むと、間に編集されたことに気づけないので、まとめて読む。 */
  async readBody(id: string, label: string): Promise<IssueBody> {
    type Labeled = { createdAt: string; label: { name: string } | null };
    const { issue } = await this.graphql<{ issue: { body: string; lastEditedAt: string | null; timelineItems: { nodes: Labeled[] } } | null }>(
      "issue(number:$number){body lastEditedAt timelineItems(last:100,itemTypes:[LABELED_EVENT]){nodes{... on LabeledEvent{createdAt label{name}}}}}",
      { number: Number(id) },
      ",$number:Int!",
    );
    if (!issue) throw new Error(t(`GitHub GraphQL -> issue #${id} を読めません`, `GitHub GraphQL -> cannot read issue #${id}`));
    const labeled = issue.timelineItems.nodes.filter((e) => e.label?.name === label).at(-1);
    return { body: issue.body, editedAt: issue.lastEditedAt, labeledAt: labeled?.createdAt ?? null };
  }

  private toIssue(i: GhIssue): Issue {
    return {
      id: String(i.number),
      number: i.number,
      title: plainText(i.title), // AI に渡る。画面に見えない指示を混ぜさせない
      body: i.body ?? "",
      bodyHtml: i.body_html ?? undefined,
      url: i.html_url,
      state: i.state,
      closedAt: i.closed_at ?? null,
      labels: i.labels.map((l) => (typeof l === "string" ? l : (l.name ?? ""))).filter(Boolean),
    };
  }

  private toComment(c: GhComment): Comment {
    return { id: String(c.id), body: c.body, author: c.user?.login ?? "", url: c.html_url };
  }

  async listByLabel(label: string): Promise<Issue[]> {
    const items = await this.getAll<GhIssue>(
      `/issues?labels=${encodeURIComponent(label)}&state=open&per_page=100&sort=created&direction=asc`,
    );
    return items.filter((i) => !i.pull_request).map((i) => this.toIssue(i));
  }

  /** リポジトリにあるラベルの名前 */
  async listLabels(): Promise<string[]> {
    return (await this.getAll<{ name: string }>("/labels?per_page=100")).map((l) => l.name);
  }

  /** PR を作るのに要る読み取り（ブランチと PR の一覧）ができるか試す。できなければ例外。 */
  async readForPullRequest(branch: string): Promise<void> {
    await this.req("GET", `/git/ref/heads/${branch.split("/").map(encodeURIComponent).join("/")}`);
    await this.req("GET", "/pulls?per_page=1");
  }

  async getIssue(id: string): Promise<Issue> {
    // full を指定すると、本文（body）と表示結果（body_html）が 1 回で読める
    return this.toIssue((await this.req<GhIssue>("GET", `/issues/${id}`, undefined, [], "application/vnd.github.full+json"))!);
  }

  async addComment(id: string, body: string): Promise<Comment> {
    return this.toComment((await this.req<GhComment>("POST", `/issues/${id}/comments`, { body }))!);
  }

  async setLabels(id: string, change: { add?: string[]; remove?: string[] }): Promise<void> {
    for (const name of change.remove ?? []) {
      await this.req("DELETE", `/issues/${id}/labels/${encodeURIComponent(name)}`, undefined, [404]); // 無いラベルは無視
    }
    if (change.add?.length) await this.req("POST", `/issues/${id}/labels`, { labels: change.add });
  }

  /** REST の PR の更新では Draft を外せないので、GraphQL を使う */
  async markReadyForReview(prNumber: number): Promise<void> {
    const { pullRequest: pr } = await this.graphql<{ pullRequest: { id: string; isDraft: boolean; state: "OPEN" | "CLOSED" | "MERGED" } | null }>(
      "pullRequest(number:$number){id isDraft state}",
      { number: prNumber },
      ",$number:Int!",
    );
    if (!pr) throw new Error(t(`GitHub GraphQL -> PR #${prNumber} を読めません`, `GitHub GraphQL -> cannot read PR #${prNumber}`));
    if (!pr.isDraft || pr.state !== "OPEN") return;
    await this.graphqlData("mutation($id:ID!){markPullRequestReadyForReview(input:{pullRequestId:$id}){pullRequest{isDraft}}}", { id: pr.id });
  }

  /**
   * ラベルが最後に付いた時刻。オーケストレーターが記録した時刻と比べるため、
   * GitHub とこのマシンの時計が大きくずれていれば、Date ヘッダーとの差で補正する。
   */
  async labeledAt(id: string, label: string): Promise<string | null> {
    let skew = 0;
    // イベントは古い順。最新の時刻を得るには全ページが必要（1 ページ目だけだと古い時刻を返してしまう）
    const events = await this.getAll<GhEvent>(`/issues/${id}/events?per_page=100`, (res) => {
      const server = Date.parse(res.headers.get("date") ?? "");
      if (!Number.isNaN(server)) skew = Date.now() - server;
    });
    const last = events.filter((e) => e.event === "labeled" && e.label?.name === label).at(-1);
    if (!last) return null;
    return new Date(Date.parse(last.created_at) + (Math.abs(skew) < CLOCK_SKEW_MIN_MS ? 0 : skew)).toISOString();
  }
}

/** rate limit の応答なら、待つ時間（ミリ秒）。403 は権限不足でも返るので、そのときは null */
function rateLimitWait(headers: Headers, status: number, text: string, now: number): number | null {
  const number = (name: string) => (headers.get(name) ? Number(headers.get(name)) : NaN);
  const retryAfter = number("retry-after");
  const exhausted = headers.get("x-ratelimit-remaining") === "0";
  if (status !== 429 && Number.isNaN(retryAfter) && !exhausted && !/rate limit/i.test(text)) return null;
  // reset は GitHub の時計なので、このマシンの時計とのずれは Date ヘッダーで補正する
  const server = Date.parse(headers.get("date") ?? "");
  const untilReset = exhausted ? number("x-ratelimit-reset") * 1000 - (Number.isNaN(server) ? now : server) : NaN;
  const wait = [retryAfter * 1000, untilReset].find((ms) => !Number.isNaN(ms)) ?? RATE_LIMIT_DEFAULT_MS;
  return Math.min(Math.max(wait, 1_000), RATE_LIMIT_MAX_MS);
}

/** Link ヘッダーから rel="next" の URL を取り出す */
export function nextLink(header: string | null): string | null {
  if (!header) return null;
  for (const part of header.split(",")) {
    const m = /<([^>]+)>\s*;\s*rel="([^"]+)"/.exec(part);
    if (m && m[2]!.split(/\s+/).includes("next")) return m[1]!;
  }
  return null;
}
