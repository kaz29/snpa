import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { claudeEnv, proxyConfig, PROXY_SOURCE } from "../src/proxy.js";

interface Seen {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

describe("認証情報の中継", () => {
  const seen: Seen[] = [];
  const upstream = http.createServer((q, r) => {
    let body = "";
    q.on("data", (d) => (body += d));
    q.on("end", () => {
      seen.push({ method: q.method!, url: q.url!, headers: q.headers, body });
      r.writeHead(q.headers["x-fail"] ? 529 : 200, { "content-type": "text/event-stream", "request-id": "r1" });
      r.write("event: a\n\n");
      setTimeout(() => r.end("event: b\n\n"), 20);
    });
  });
  const children: ReturnType<typeof spawn>[] = [];
  before(() => new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve)));
  after(() => {
    for (const c of children) c.kill();
    upstream.close();
  });

  /** コンテナの中と同じ渡し方で、ホストの Node.js で動かす */
  async function start(over: Record<string, unknown> = {}, auth = proxyConfig("CLAUDE_CODE_OAUTH_TOKEN", { CLAUDE_CODE_OAUTH_TOKEN: "real" })) {
    const child = spawn(process.execPath, ["--input-type=module", "-e", PROXY_SOURCE], { stdio: ["pipe", "pipe", "inherit"] });
    children.push(child);
    child.stdin.write(`${JSON.stringify({ ...auth, port: 0, upstream: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`, ...over })}\n`);
    const [line] = await once(child.stdout.setEncoding("utf8"), "data");
    return { child, port: Number(/^ready (\d+)/.exec(line)![1]) };
  }
  const send = (port: number, method: string, path: string, headers: http.OutgoingHttpHeaders = {}, body = "") =>
    new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
      const q = http.request({ host: "127.0.0.1", port, method, path, headers }, (r) => {
        let text = "";
        r.setEncoding("utf8").on("data", (d) => (text += d));
        r.on("end", () => resolve({ status: r.statusCode!, headers: r.headers, body: text }));
      });
      q.on("error", reject);
      q.end(body);
    });

  it("認証のヘッダーだけを本物に差し替え、他のヘッダー・本文・応答はそのまま通す", async () => {
    const { port } = await start();
    const r = await send(port, "POST", "/v1/messages?beta=true", { authorization: "Bearer snpa-placeholder", "x-api-key": "k", "anthropic-beta": "b1", "anthropic-version": "v1" }, "本文");
    assert.deepEqual([r.status, r.headers["request-id"], r.body], [200, "r1", "event: a\n\nevent: b\n\n"]);
    const s = seen.at(-1)!;
    assert.deepEqual([s.method, s.url, s.body], ["POST", "/v1/messages?beta=true", "本文"]);
    assert.deepEqual([s.headers.authorization, s.headers["x-api-key"], s.headers["anthropic-beta"], s.headers["anthropic-version"]], ["Bearer real", undefined, "b1", "v1"]);
    assert.equal((await send(port, "POST", "/v1/messages", { "x-fail": "1" })).status, 529, "失敗の応答も通す");
  });

  it("API キーは x-api-key で渡す", async () => {
    const { port } = await start({}, proxyConfig("ANTHROPIC_API_KEY", { ANTHROPIC_API_KEY: "real-key" }));
    await send(port, "POST", "/v1/messages", { "x-api-key": "snpa-placeholder" });
    assert.deepEqual([seen.at(-1)!.headers["x-api-key"], seen.at(-1)!.headers.authorization], ["real-key", undefined]);
  });

  it("決めた要求以外は、API に送らずに断る", async () => {
    const { port } = await start();
    const count = seen.length;
    for (const [method, path] of [["GET", "/v1/messages"], ["GET", "/v1/models"], ["POST", "/v1/messages/../files"], ["POST", "/v1/files"], ["POST", "//v1/messages"], ["POST", "http://other.test/v1/messages"]] as const) {
      assert.equal((await send(port, method, path)).status, 403, `${method} ${path}`);
    }
    assert.equal(seen.length, count);
  });

  it("API につながらなければ 502 を返し、動き続ける。標準入力が閉じたら終わる", async () => {
    const { child, port } = await start({ upstream: "http://127.0.0.1:1" });
    for (let i = 0; i < 2; i++) assert.equal((await send(port, "POST", "/v1/messages")).status, 502);
    child.stdin!.end();
    assert.deepEqual(await once(child, "exit"), [0, null]);
  });

  it("作業用コンテナに渡す環境変数に、本物は入らない", () => {
    assert.deepEqual(claudeEnv("ANTHROPIC_API_KEY"), { ANTHROPIC_BASE_URL: "http://claude-proxy:8080", ANTHROPIC_API_KEY: "snpa-placeholder", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" });
  });
});
