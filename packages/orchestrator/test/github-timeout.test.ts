import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { GitHubTracker } from "../src/adapters/github.js";
import { TrackerPermissionError } from "../src/orchestrator/ports.js";
import { SNPA, setup, sleep } from "./helpers.js";

/* GitHub への要求の時間の上限（docs/specs/issue-244.md）。上限は本物の時間で確かめるので、テストは並べて動かす */

/** 上限の 30 秒より後まで応答を待っていたら失敗にする */
const GIVE_UP_MS = 45_000;
const T = { timeout: 90_000 };

async function serve(handle: (req: IncomingMessage, res: ServerResponse, count: number) => void) {
  let count = 0;
  const server = createServer((req, res) => {
    req.resume();
    handle(req, res, ++count);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { apiBase: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, count: () => count };
}

const json = (res: ServerResponse, body: unknown, headers: Record<string, string> = {}) =>
  res.writeHead(200, { "Content-Type": "application/json", ...headers }).end(JSON.stringify(body));
const tracker = (apiBase: string) => new GitHubTracker({ owner: "o", repo: "r", token: "t", apiBase });

/** 上限で失敗することを確かめる。権限の不足とは扱わない（プロジェクトを止めない） */
async function timesOut(request: () => Promise<unknown>) {
  const at = Date.now();
  let timer: NodeJS.Timeout | undefined;
  const result = await Promise.race([
    request().then(() => ({ error: null }), (error: unknown) => ({ error })),
    new Promise<"waiting">((r) => (timer = setTimeout(() => r("waiting"), GIVE_UP_MS))),
  ]);
  clearTimeout(timer);
  assert.notEqual(result, "waiting", `${GIVE_UP_MS / 1000} 秒たっても応答を待っている`);
  const { error } = result as { error: unknown };
  assert.ok(error instanceof Error, "失敗にする");
  assert.ok(!(error instanceof TrackerPermissionError), error.message);
  const elapsed = Date.now() - at;
  assert.ok(elapsed >= 29_000, `30 秒より早く打ち切った: ${elapsed} ms`);
}

describe("GitHub への要求の時間の上限", { concurrency: true }, () => {
  it("応答が無ければ 30 秒で失敗し、次の要求は送れる", T, async () => {
    const gh = await serve((_req, res, n) => {
      if (n > 1) json(res, []);
    });
    const t = tracker(gh.apiBase);
    await timesOut(() => t.listByLabel("ai:ready"));
    assert.deepEqual(await t.listByLabel("ai:ready"), []);
    assert.equal(gh.count(), 2);
  });

  it("本文の途中で応答が止まっても、30 秒で失敗する", T, async () => {
    const gh = await serve((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" }).write("[");
    });
    await timesOut(() => tracker(gh.apiBase).listByLabel("ai:ready"));
  });

  it("書き込み（コメント）も 30 秒で失敗する。勝手に送り直さない", T, async () => {
    const gh = await serve(() => {});
    await timesOut(() => tracker(gh.apiBase).addComment("1", "x"));
    assert.equal(gh.count(), 1);
  });

  it("GraphQL も 30 秒で失敗する", T, async () => {
    const gh = await serve(() => {});
    await timesOut(() => tracker(gh.apiBase).readGraphql());
  });

  it("上限より前に届く応答は、遅くても受け取る", T, async () => {
    const gh = await serve((_req, res) => {
      setTimeout(() => json(res, [{ name: "bug" }]), 25_000);
    });
    assert.deepEqual(await tracker(gh.apiBase).listLabels(), ["bug"]);
  });

  it("上限は要求ごと。合計が 30 秒を超える複数ページの一覧も読める", T, async () => {
    let base = "";
    const gh = await serve((_req, res, n) => {
      const next: Record<string, string> = n === 1 ? { Link: `<${base}/repos/o/r/labels?page=2>; rel="next"` } : {};
      setTimeout(() => json(res, [{ name: `p${n}` }], next), 17_000);
    });
    base = gh.apiBase;
    assert.deepEqual(await tracker(gh.apiBase).listLabels(), ["p1", "p2"]);
  });

  it("snpa start は、応答が無ければその回を失敗にして、次の回にやり直す", T, async () => {
    const s = setup();
    let lists = 0;
    const gh = await serve((req, res) => {
      const url = new URL(req.url!, "http://x");
      if (!url.searchParams.has("labels")) return void json(res, []);
      if (++lists > 1) json(res, []); // 最初の一覧の取得だけ、応答しない
    });
    const path = join(s.root, "config.json");
    const { repo, ...rest } = s.config;
    writeFileSync(path, JSON.stringify({ ...rest, repo: { ...repo, apiBase: gh.apiBase }, proposer: { command: ["true"] }, pollIntervalMs: 100 }));
    const child: ChildProcess = spawn(process.execPath, [SNPA, "start", path], {
      cwd: s.root, env: { ...process.env, GITHUB_TOKEN: "dummy-token" }, stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    for (const stream of [child.stdout!, child.stderr!]) stream.on("data", (b) => (output += b));
    const closed = new Promise<number | null>((r) => child.on("close", r));
    try {
      const deadline = Date.now() + GIVE_UP_MS;
      while (lists < 2 && Date.now() < deadline) await sleep(50);
      assert.ok(lists >= 2, `一覧の取得をやり直していない:\n${output}`);
      assert.match(output, /"level":"error".*"message":"tick failed"/);
      child.kill("SIGINT");
      assert.equal(await closed, 0, output);
    } finally {
      child.kill("SIGKILL");
    }
  });
});

it("docs/orchestrator.md に、要求の上限と SIGHUP の扱いがある", () => {
  const doc = readFileSync(resolve(import.meta.dirname, "../../../docs/orchestrator.md"), "utf8");
  assert.match(doc, /GitHub[^\n]*30 ?秒|30 ?秒[^\n]*GitHub/);
  assert.match(doc, /SIGHUP/);
});
