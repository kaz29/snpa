import { findUnseen, issueSpecPath, issueSpecText, parseSpecLine, plainText, unseenReason, type RunRequest } from "@snpa/common";
import { RunFailure } from "./flow.js";
import { callGitHub, type GitHubAccess } from "./pull-request.js";

/* run --issue の指示書を、issue の本文から用意する（docs/issue-spec.md） */

export interface IssueSpec {
  issue: Required<Pick<RunRequest["issue"], "id">> & Pick<RunRequest["issue"], "title">;
  /** リポジトリの中でのパス */
  path: string;
  text: string;
}

/** 本文が後から編集されたかは見ない。内容には、このコマンドを実行した人が責任を持つ。 */
export async function readIssueSpec(gh: GitHubAccess, number: number, signal: AbortSignal): Promise<IssueSpec> {
  const bad = (why: string) => new RunFailure("ISSUE_INVALID", `issue #${number} を使えません: ${why}`, false);
  const res = await callGitHub(gh, "GET", `/repos/${encodeURIComponent(gh.owner)}/${encodeURIComponent(gh.repo)}/issues/${number}`, undefined, signal, "ISSUE_FETCH_FAILED", "application/vnd.github.full+json");
  if (!res.ok) {
    const detail = `${res.what} -> ${res.status} ${res.text.slice(0, 1_000)}`;
    if (res.status >= 500 || res.rateLimited) throw new RunFailure("ISSUE_FETCH_FAILED", `issue #${number} を取得できません: ${detail}`, true);
    throw bad(`${detail}\n番号と、GITHUB_TOKEN に ${gh.owner}/${gh.repo} の Issues の読み取りの権限があるかを確かめてください`);
  }
  const issue = res.json as { number: number; title: string; body: string | null; body_html?: string | null; state: string; pull_request?: unknown };
  if (issue.number !== number) throw bad("別のリポジトリに移されています"); // 移した先に転送される
  if (issue.pull_request) throw bad("PR の番号です");
  if (issue.state !== "open") throw bad("閉じています。続けるなら、開き直してください");
  const body = issue.body ?? "";
  const unseen = findUnseen(body, issue.body_html ?? undefined);
  if (unseen?.why === "no-html") throw new RunFailure("ISSUE_FETCH_FAILED", `issue #${number} を取得できません: 本文の表示結果（body_html）が応答にないため、本文を確かめられません。もう一度実行してください`, true);
  if (unseen) throw bad(`${unseenReason(unseen)}\nそれでも使えなければ、本文から消すか、指示書をファイルにして --spec <パス> を付けて実行してください`);
  const line = parseSpecLine(body);
  if (line === "invalid") throw bad("本文の `spec:` の行からパスを読めません。本文を指示書にするなら、行を消してください（yaml などの例は、コードブロックに入れてください）");
  if (line) throw bad(`本文で、指示書のファイルが指定されています。代わりに --spec ${line.path} を付けて実行してください`);
  const text = issueSpecText(body);
  if (!text) throw bad("本文が空です");
  return { issue: { id: String(number), title: plainText(issue.title) }, path: issueSpecPath(number), text };
}
