import type { Blocker } from "@snpa/common";
import { TrackerPermissionError, type BlockerProposal, type Comment, type Issue, type Proposer, type Tracker } from "../src/orchestrator/ports.js";

/** インメモリのトラッカー。ラベル付与者は actorOf で指定する。 */
export class FakeTracker implements Tracker {
  issues = new Map<string, Issue>();
  comments = new Map<string, Comment[]>(); // issueId -> comments
  private nextCommentId = 1;
  private editTimes = new Map<string, string>(); // issueId -> 本文を最後に編集した時刻
  private labelTimes = new Map<string, string>(); // `${issueId} ${label}` -> 最後に付いた時刻

  constructor(private readonly now: () => Date = () => new Date()) {}

  private failures = new Map<string, number>(); // メソッド名 -> 残りの失敗回数

  /** 次の count 回の呼び出しを失敗させる（API の一時的な障害の再現） */
  failNext(method: "listByLabel" | "getIssue" | "readBody" | "labeledAt" | "setLabels" | "addComment" | "markReadyForReview", count: number) {
    this.failures.set(method, count);
  }
  private maybeFail(method: string) {
    const left = this.failures.get(method) ?? 0;
    if (left <= 0) return;
    this.failures.set(method, left - 1);
    throw new Error(`${method} failed`);
  }

  /** ラベルの変更を、権限の不足で断る条件。null なら断らない。一時的な失敗は failNext で再現する */
  private denied: ((change: { add?: string[]; remove?: string[] }) => boolean) | null = null;
  /** 以後、when に当てはまるラベルの変更を、権限の不足で断る（トークンに書き込み権限が無い想定） */
  denyLabels(when: (change: { add?: string[]; remove?: string[] }) => boolean = () => true) {
    this.denied = when;
  }
  /** 権限を直した想定 */
  allowLabels() {
    this.denied = null;
  }

  /** PR の番号 -> 状態。登録の無い番号は、開いている Draft の PR（偽 sandbox が作ったもの） */
  private pulls = new Map<number, { state: "open" | "closed" | "merged"; draft: boolean }>();
  pull(number: number) {
    let p = this.pulls.get(number);
    if (!p) this.pulls.set(number, (p = { state: "open", draft: true }));
    return p;
  }
  /** Draft を外そうとした記録。labels は、その時点で PR と同じ番号の issue に付いていたラベル */
  readyCalls: { number: number; labels: string[] }[] = [];
  /** true の間は、Draft を外す操作が一時的な失敗になる */
  readyFails = false;
  private readyDenied = new Set<number>();
  /** この PR の Draft を外す操作を、権限の不足で断る */
  denyReady(number: number) {
    this.readyDenied.add(number);
  }
  /** 開いている Draft の PR だけを、Draft でなくする。ほかは何もしない */
  async markReadyForReview(number: number) {
    this.readyCalls.push({ number, labels: [...(this.issues.get(String(number))?.labels ?? [])] });
    this.maybeFail("markReadyForReview");
    if (this.readyFails) throw new Error("markReadyForReview failed");
    if (this.readyDenied.has(number)) throw new TrackerPermissionError("Resource not accessible by personal access token");
    const p = this.pull(number);
    if (p.state === "open") p.draft = false;
  }

  add(partial: Partial<Issue> & { number: number }): Issue {
    const issue: Issue = {
      id: String(partial.number),
      number: partial.number,
      title: partial.title ?? `issue ${partial.number}`,
      body: partial.body ?? "",
      bodyHtml: partial.bodyHtml,
      url: `https://example.test/issues/${partial.number}`,
      labels: partial.labels ?? [],
      state: partial.state ?? "open",
      closedAt: partial.closedAt ?? null,
    };
    this.issues.set(issue.id, issue);
    for (const l of issue.labels) this.stamp(issue.id, l);
    return issue;
  }

  private stamp(id: string, label: string) {
    this.labelTimes.set(`${id} ${label}`, this.now().toISOString());
  }
  async labeledAt(id: string, label: string) {
    this.maybeFail("labeledAt");
    return this.labelTimes.get(`${id} ${label}`) ?? null;
  }

  async readBody(id: string, label: string) {
    this.maybeFail("readBody");
    return { body: this.issues.get(id)!.body, editedAt: this.editTimes.get(id) ?? null, labeledAt: this.labelTimes.get(`${id} ${label}`) ?? null };
  }

  /** listByLabel が返し続ける古い内容（GitHub の一覧の反映の遅れの再現） */
  private stale = new Map<string, Issue>();
  /** この issue の今の内容を、以後の listByLabel で返し続ける */
  freezeInList(id: string) {
    const i = this.issues.get(id)!;
    this.stale.set(id, { ...i, labels: [...i.labels] });
  }

  async listByLabel(label: string) {
    this.maybeFail("listByLabel");
    return [...this.issues.values()].map((i) => this.stale.get(i.id) ?? i).filter((i) => i.state === "open" && i.labels.includes(label)).map(({ bodyHtml: _, ...i }) => ({ ...i, labels: [...i.labels] })); // 本物の一覧は、表示結果を読まない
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
  async setLabels(id: string, change: { add?: string[]; remove?: string[] }) {
    this.maybeFail("setLabels");
    if (this.denied?.(change)) throw new TrackerPermissionError("Resource not accessible by personal access token");
    const i = this.issues.get(id)!;
    i.labels = i.labels.filter((l) => !(change.remove ?? []).includes(l));
    for (const l of change.add ?? [])
      if (!i.labels.includes(l)) {
        i.labels.push(l);
        this.stamp(id, l);
      }
  }

  // --- テスト用の「人の操作」 ---
  close(id: string) {
    Object.assign(this.issues.get(id)!, { state: "closed", closedAt: this.now().toISOString() });
  }
  reopen(id: string) {
    Object.assign(this.issues.get(id)!, { state: "open", closedAt: null });
  }
  humanEdits(id: string, body: string, bodyHtml?: string) {
    Object.assign(this.issues.get(id)!, { body, bodyHtml });
    this.editTimes.set(id, this.now().toISOString());
  }
  humanLabels(id: string, label: string) {
    const i = this.issues.get(id)!;
    if (i.labels.includes(label)) return;
    i.labels.push(label);
    this.stamp(id, label);
  }
  humanUnlabels(id: string, label: string) {
    const i = this.issues.get(id)!;
    i.labels = i.labels.filter((l) => l !== label);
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
