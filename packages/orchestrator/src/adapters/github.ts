import type { Comment, Issue, Tracker } from "../orchestrator/ports.js";

interface GhIssue {
  number: number;
  title: string;
  body: string | null;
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

export interface GitHubOptions {
  owner: string;
  repo: string;
  token: string;
  apiBase?: string; // GHES の場合に指定
  fetch?: typeof fetch; // テスト用
}

/** GitHub Issues を Tracker として使うアダプタ（REST API）。 */
export class GitHubTracker implements Tracker {
  private readonly base: string;
  private readonly f: typeof fetch;

  constructor(private readonly o: GitHubOptions) {
    this.base = `${(o.apiBase ?? "https://api.github.com").replace(/\/$/, "")}/repos/${o.owner}/${o.repo}`;
    this.f = o.fetch ?? fetch;
  }

  private async send(method: string, url: string, body?: unknown): Promise<Response> {
    return this.f(url, {
      method,
      headers: {
        Authorization: `Bearer ${this.o.token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  }

  private async req<T>(method: string, path: string, body?: unknown, okStatuses: number[] = []): Promise<T | null> {
    const res = await this.send(method, `${this.base}${path}`, body);
    if (okStatuses.includes(res.status)) return null;
    if (!res.ok) throw new Error(`GitHub ${method} ${path} -> ${res.status} ${await res.text()}`);
    return res.status === 204 ? null : ((await res.json()) as T);
  }

  /**
   * GET の一覧を Link ヘッダー（rel="next"）を辿って全ページ取得する。
   * 途中で打ち切ると古い順の一覧では最新の要素を取りこぼすため、上限を超えたら例外にする（黙って一部を返さない）。
   */
  private async getAll<T>(path: string, onResponse?: (res: Response) => void, maxPages = 100): Promise<T[]> {
    const out: T[] = [];
    let url: string | null = `${this.base}${path}`;
    for (let page = 0; url; page++) {
      if (page >= maxPages) throw new Error(`GitHub GET ${path} -> ${maxPages} ページを超えました`);
      const res = await this.send("GET", url);
      if (!res.ok) throw new Error(`GitHub GET ${url} -> ${res.status} ${await res.text()}`);
      onResponse?.(res);
      out.push(...((await res.json()) as T[]));
      url = nextLink(res.headers.get("link"));
      // トークンを付けて送るため、API と同じオリジン以外には辿らない
      if (url && new URL(url).origin !== new URL(this.base).origin) throw new Error(`GitHub GET ${path} -> 想定外のページURL: ${url}`);
    }
    return out;
  }

  private toIssue(i: GhIssue): Issue {
    return {
      id: String(i.number),
      number: i.number,
      title: i.title,
      body: i.body ?? "",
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
    return this.toIssue((await this.req<GhIssue>("GET", `/issues/${id}`))!);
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

/** Link ヘッダーから rel="next" の URL を取り出す */
export function nextLink(header: string | null): string | null {
  if (!header) return null;
  for (const part of header.split(",")) {
    const m = /<([^>]+)>\s*;\s*rel="([^"]+)"/.exec(part);
    if (m && m[2]!.split(/\s+/).includes("next")) return m[1]!;
  }
  return null;
}
