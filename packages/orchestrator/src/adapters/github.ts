import type { Comment, Issue, Tracker } from "../orchestrator/ports.js";

interface GhIssue {
  number: number;
  title: string;
  body: string | null;
  html_url: string;
  state: "open" | "closed";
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
  actor?: { login: string } | null;
}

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

  private async req<T>(method: string, path: string, body?: unknown, okStatuses: number[] = []): Promise<T | null> {
    const res = await this.f(`${this.base}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.o.token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (okStatuses.includes(res.status)) return null;
    if (!res.ok) throw new Error(`GitHub ${method} ${path} -> ${res.status} ${await res.text()}`);
    return res.status === 204 ? null : ((await res.json()) as T);
  }

  private toIssue(i: GhIssue): Issue {
    return {
      id: String(i.number),
      number: i.number,
      title: i.title,
      body: i.body ?? "",
      url: i.html_url,
      state: i.state,
      labels: i.labels.map((l) => (typeof l === "string" ? l : (l.name ?? ""))).filter(Boolean),
    };
  }

  private toComment(c: GhComment): Comment {
    return { id: String(c.id), body: c.body, author: c.user?.login ?? "", url: c.html_url };
  }

  async listByLabel(label: string): Promise<Issue[]> {
    const items = await this.req<GhIssue[]>(
      "GET",
      `/issues?labels=${encodeURIComponent(label)}&state=open&per_page=100&sort=created&direction=asc`,
    );
    return (items ?? []).filter((i) => !i.pull_request).map((i) => this.toIssue(i));
  }

  async getIssue(id: string): Promise<Issue> {
    return this.toIssue((await this.req<GhIssue>("GET", `/issues/${id}`))!);
  }

  async addComment(id: string, body: string): Promise<Comment> {
    return this.toComment((await this.req<GhComment>("POST", `/issues/${id}/comments`, { body }))!);
  }

  async getComment(_id: string, commentId: string): Promise<Comment> {
    return this.toComment((await this.req<GhComment>("GET", `/issues/comments/${commentId}`))!);
  }

  async setLabels(id: string, change: { add?: string[]; remove?: string[] }): Promise<void> {
    for (const name of change.remove ?? []) {
      await this.req("DELETE", `/issues/${id}/labels/${encodeURIComponent(name)}`, undefined, [404]); // 無いラベルは無視
    }
    if (change.add?.length) await this.req("POST", `/issues/${id}/labels`, { labels: change.add });
  }

  async getLabelActor(id: string, label: string): Promise<string | null> {
    const events = (await this.req<GhEvent[]>("GET", `/issues/${id}/events?per_page=100`)) ?? [];
    const last = events.filter((e) => e.event === "labeled" && e.label?.name === label).at(-1);
    return last?.actor?.login ?? null;
  }
}
