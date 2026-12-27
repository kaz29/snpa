import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export interface FakePull { number: number; html_url: string; head: { ref: string }; state: string; title: string; body: string; draft: boolean; base: string }
interface FakeReply { status: number; message: string; headers?: Record<string, string> }

/** PR の一覧と作成、本文の変更だけを持つ、偽の GitHub API。リポジトリごとに分かれている */
export async function startFakeGitHub() {
  const repos = new Map<string, FakePull[]>();
  const requests: { repo: string; method: string; auth?: string; query: string }[] = [];
  const failures = new Map<string, FakeReply[]>();
  const pulls = (repo: string) => repos.get(repo) ?? repos.set(repo, []).get(repo)!;
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const url = new URL(req.url!, "http://x");
    const [, repo, id] = url.pathname.match(/^\/repos\/o\/([^/]+)\/pulls(?:\/(\d+))?$/) ?? [];
    const send = (status: number, body: unknown, headers = {}) => res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));
    if (!repo) return send(404, { message: "Not Found" });
    const method = req.method!;
    requests.push({ repo, method, auth: req.headers.authorization, query: decodeURIComponent(url.search) });
    const failed = failures.get(`${method} ${repo}`)?.shift();
    if (failed) return send(failed.status, { message: failed.message }, failed.headers);
    if (method === "GET") {
      const head = url.searchParams.get("head");
      return send(200, pulls(repo).filter((p) => p.state === "open" && `o:${p.head.ref}` === head));
    }
    if (method === "PATCH") {
      const pull = pulls(repo).find((p) => p.number === Number(id));
      return pull ? send(200, Object.assign(pull, JSON.parse(text))) : send(404, { message: "Not Found" });
    }
    const { head, ...input } = JSON.parse(text);
    const number = pulls(repo).length + 7;
    const pull = { ...input, number, html_url: `https://github.com/o/${repo}/pull/${number}`, head: { ref: head }, state: "open" };
    pulls(repo).push(pull);
    send(201, pull);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return {
    apiBase: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    pulls,
    requests: (repo: string) => requests.filter((r) => r.repo === repo),
    /** 次の要求を失敗させる。重ねると順に使う */
    fail: (method: string, repo: string, ...replies: FakeReply[]) => void failures.set(`${method} ${repo}`, replies),
    close: () => new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); }),
  };
}
export type FakeGitHub = Awaited<ReturnType<typeof startFakeGitHub>>;
