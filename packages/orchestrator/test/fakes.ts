import type { Blocker } from "@agent-sandbox/common";
import type { BlockerProposal, Comment, Issue, Proposer, Tracker } from "../src/orchestrator/ports.js";

/** インメモリのトラッカー。ラベル付与者は actorOf で指定する。 */
export class FakeTracker implements Tracker {
  issues = new Map<string, Issue>();
  comments = new Map<string, Comment[]>(); // issueId -> comments
  actorOf = new Map<string, string>(); // `${issueId}:${label}` -> login
  private nextCommentId = 1;
  private failures = new Map<string, number>(); // メソッド名 -> 残りの失敗回数

  /** 次の count 回の呼び出しを失敗させる（API の一時的な障害の再現） */
  failNext(method: "getIssue" | "setLabels" | "addComment", count: number) {
    this.failures.set(method, count);
  }
  private maybeFail(method: string) {
    const left = this.failures.get(method) ?? 0;
    if (left <= 0) return;
    this.failures.set(method, left - 1);
    throw new Error(`${method} failed`);
  }

  add(partial: Partial<Issue> & { number: number }): Issue {
    const issue: Issue = {
      id: String(partial.number),
      number: partial.number,
      title: partial.title ?? `issue ${partial.number}`,
      body: partial.body ?? "",
      url: `https://example.test/issues/${partial.number}`,
      labels: partial.labels ?? [],
      state: partial.state ?? "open",
    };
    this.issues.set(issue.id, issue);
    return issue;
  }

  async listByLabel(label: string) {
    return [...this.issues.values()].filter((i) => i.state === "open" && i.labels.includes(label)).map((i) => ({ ...i, labels: [...i.labels] }));
  }
  async getIssue(id: string) {
    this.maybeFail("getIssue");
    const i = this.issues.get(id);
    if (!i) throw new Error(`no issue ${id}`);
    return { ...i, labels: [...i.labels] };
  }
  async addComment(id: string, body: string) {
    this.maybeFail("addComment");
    const c: Comment = { id: String(this.nextCommentId++), body, author: "bot", url: `https://example.test/issues/${id}#c${this.nextCommentId}` };
    this.comments.set(id, [...(this.comments.get(id) ?? []), c]);
    return c;
  }
  async getComment(id: string, commentId: string) {
    const c = (this.comments.get(id) ?? []).find((x) => x.id === commentId);
    if (!c) throw new Error(`no comment ${commentId}`);
    return c;
  }
  async setLabels(id: string, change: { add?: string[]; remove?: string[] }) {
    this.maybeFail("setLabels");
    const i = this.issues.get(id)!;
    i.labels = i.labels.filter((l) => !(change.remove ?? []).includes(l));
    for (const l of change.add ?? []) if (!i.labels.includes(l)) i.labels.push(l);
  }
  async getLabelActor(id: string, label: string) {
    return this.actorOf.get(`${id}:${label}`) ?? null;
  }

  // --- テスト用の「人の操作」 ---
  humanLabels(id: string, label: string, actor: string) {
    const i = this.issues.get(id)!;
    if (!i.labels.includes(label)) i.labels.push(label);
    this.actorOf.set(`${id}:${label}`, actor);
  }
  humanEditsLastComment(id: string, edit: (body: string) => string) {
    const list = this.comments.get(id)!;
    const last = list[list.length - 1]!;
    last.body = edit(last.body);
  }
  lastComment(id: string) {
    return (this.comments.get(id) ?? []).at(-1);
  }
  labelsOf(id: string) {
    return [...this.issues.get(id)!.labels].sort();
  }
}

export class FakeProposer implements Proposer {
  calls = 0;
  async propose(input: { issue: Issue; blockers: Blocker[]; specText: string | null }): Promise<BlockerProposal[]> {
    this.calls++;
    return input.blockers.map((b) => ({ blockerId: b.id, answer: "最大100、既定20（AI案）", rationale: "既存の一覧APIと揃えるのが自然" }));
  }
}
