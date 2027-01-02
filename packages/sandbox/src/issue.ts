import { findUnseen, issueSpecPath, issueSpecText, parseSpecLine, plainText, t, unseenReason, type RunRequest } from "@snpa/common";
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
  const bad = (why: string) => new RunFailure("ISSUE_INVALID", t(`issue #${number} を使えません: ${why}`, `Cannot use issue #${number}: ${why}`), false);
  const res = await callGitHub(gh, "GET", `/repos/${encodeURIComponent(gh.owner)}/${encodeURIComponent(gh.repo)}/issues/${number}`, undefined, signal, "ISSUE_FETCH_FAILED", "application/vnd.github.full+json");
  if (!res.ok) {
    const detail = `${res.what} -> ${res.status} ${res.text.slice(0, 1_000)}`;
    if (res.status >= 500 || res.rateLimited) throw new RunFailure("ISSUE_FETCH_FAILED", t(`issue #${number} を取得できません: ${detail}`, `Cannot get issue #${number}: ${detail}`), true);
    throw bad(t(
      `${detail}\n番号と、GITHUB_TOKEN に ${gh.owner}/${gh.repo} の Issues の読み取りの権限があるかを確かめてください`,
      `${detail}\nCheck the number, and that GITHUB_TOKEN has read permission for Issues of ${gh.owner}/${gh.repo}`,
    ));
  }
  const issue = res.json as { number: number; title: string; body: string | null; body_html?: string | null; state: string; pull_request?: unknown };
  if (issue.number !== number) throw bad(t("別のリポジトリに移されています", "it has been moved to another repository")); // 移した先に転送される
  if (issue.pull_request) throw bad(t("PR の番号です", "this is a PR number"));
  if (issue.state !== "open") throw bad(t("閉じています。続けるなら、開き直してください", "it is closed. Reopen it to continue"));
  const body = issue.body ?? "";
  const unseen = findUnseen(body, issue.body_html ?? undefined);
  if (unseen?.why === "no-html") throw new RunFailure("ISSUE_FETCH_FAILED", t(
    `issue #${number} を取得できません: 本文の表示結果（body_html）が応答にないため、本文を確かめられません。もう一度実行してください`,
    `Cannot get issue #${number}: the response has no rendered body (body_html), so the body cannot be checked. Run it again`,
  ), true);
  if (unseen) {
    throw bad(t(
      `${unseenReason(unseen)}\nそれでも使えなければ、本文から消すか、指示書をファイルにして --spec <パス> を付けて実行してください`,
      `${unseenReason(unseen)}\nIf it still cannot be used, remove it from the body, or put the spec in a file and run with --spec <path>`,
    ));
  }
  const line = parseSpecLine(body);
  if (line === "invalid") throw bad(t(
    "本文の `spec:` の行からパスを読めません。本文を指示書にするなら、行を消してください（yaml などの例は、コードブロックに入れてください）",
    "cannot read a path from the `spec:` line in the body. To use the body as the spec, remove the line (put examples such as yaml in a code block)",
  ));
  if (line) throw bad(t(`本文で、指示書のファイルが指定されています。代わりに --spec ${line.path} を付けて実行してください`, `the body names a spec file. Run with --spec ${line.path} instead`));
  const text = issueSpecText(body);
  if (!text) throw bad(t("本文が空です", "the body is empty"));
  return { issue: { id: String(number), title: plainText(issue.title) }, path: issueSpecPath(number), text };
}
