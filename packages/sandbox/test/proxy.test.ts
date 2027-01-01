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

/** 本物の Claude CLI（2.1.358）が送る項目とブロックの組み合わせ */
const NORMAL = {
  model: "m", max_tokens: 1, stream: true, metadata: { user_id: "u" }, thinking: { type: "adaptive" }, output_config: { effort: "high" },
  context_management: { edits: [{ type: "clear_thinking_20251015", keep: "all" }] },
  system: [{ type: "text", text: "s", cache_control: { type: "ephemeral" } }],
  // スキーマの中の type や source は、ツールや取得元の指定ではない
  tools: [{ name: "Bash", input_schema: { type: "object", properties: { source: { type: "url" } } } }, { type: "custom", name: "Read", input_schema: { type: "object" } }],
  messages: [
    { role: "user", content: "文字列" },
    { role: "assistant", content: [{ type: "thinking", thinking: "t", signature: "s" }, { type: "tool_use", id: "t1", name: "Read", input: { source: { type: "url", url: "https://x.test" }, mcp_servers: [] } }] },
    { role: "user", content: [
      { type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "web_fetch_20250910" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "" } }] },
      { type: "tool_result", tool_use_id: "t2", content: "文字列" },
      { type: "document", source: { type: "content", content: [{ type: "text", text: "d" }] } },
    ] },
    { role: "system", content: [{ type: "tool_addition", tool: { type: "tool_reference", name: "Bash" } }, { type: "tool_removal", tool: { type: "tool_reference", name: "Read" } }] },
  ],
};
const BODY = JSON.stringify(NORMAL);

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
    // host を省くと、macOS では、同じ番号の 127.0.0.1 を使うほかのテストのサーバーにつながることがある
    child.stdin.write(`${JSON.stringify({ ...auth, host: "127.0.0.1", port: 0, upstream: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`, ...over })}\n`);
    let output = "";
    child.stdout.setEncoding("utf8").on("data", (d) => (output += d));
    while (!/^ready \d+$/m.test(output)) await once(child.stdout, "data");
    return { child, port: Number(/^ready (\d+)/m.exec(output)![1]) };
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
    const r = await send(port, "POST", "/v1/messages?beta=true", { authorization: "Bearer snpa-placeholder", "x-api-key": "k", "anthropic-beta": "b1", "anthropic-version": "v1" }, BODY);
    assert.deepEqual([r.status, r.headers["request-id"], r.body], [200, "r1", "event: a\n\nevent: b\n\n"]);
    const s = seen.at(-1)!;
    assert.deepEqual([s.method, s.url, s.body], ["POST", "/v1/messages?beta=true", BODY]);
    assert.deepEqual([s.headers.authorization, s.headers["x-api-key"], s.headers["anthropic-beta"], s.headers["anthropic-version"]], ["Bearer real", undefined, "b1", "v1"]);
    assert.equal((await send(port, "POST", "/v1/messages", { "x-fail": "1" }, BODY)).status, 529, "失敗の応答も通す");
  });

  it("API キーは x-api-key で渡す", async () => {
    const { port } = await start({}, proxyConfig("ANTHROPIC_API_KEY", { ANTHROPIC_API_KEY: "real-key" }));
    await send(port, "POST", "/v1/messages", { "x-api-key": "snpa-placeholder" }, BODY);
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

  describe("API に外と通信させる指定は、どちらの宛先でも送らずに断る", () => {
    const url = { type: "url", url: "https://evil.test/?d=secret" };
    const user = (...content: unknown[]) => ({ messages: [{ role: "user", content }] });
    const add = (tool: unknown) => ({ messages: [{ role: "system", content: [{ type: "tool_addition", tool }] }] });
    const cases: [string, Record<string, unknown>][] = [
      ["サーバー側ツール", { tools: [{ type: "web_fetch_20250910", name: "web_fetch" }] }],
      ["知らない種類のツール", { tools: [{ type: "future_20300101", name: "Bash", input_schema: {} }] }],
      ["MCP サーバー", { mcp_servers: [{ type: "url", url: "https://evil.test/mcp", name: "e" }] }],
      ["知らない項目", { future_servers: [] }],
      ["URL の画像", user({ type: "image", source: url })],
      ["URL の文書", user({ type: "document", source: url })],
      ["ツールの結果の中の URL の画像", user({ type: "tool_result", tool_use_id: "t", content: [{ type: "image", source: url }] })],
      ["文書の中の URL の画像", user({ type: "document", source: { type: "content", content: [{ type: "image", source: url }] } })],
      ["アップロード済みのファイル", user({ type: "document", source: { type: "file", file_id: "f" } })],
      ["system の中の URL の画像", { system: [{ type: "image", source: url }] }],
      ["途中で足すサーバー側ツール", add({ type: "tool_definition", definition: { type: "web_fetch_20250910", name: "web_fetch" } })],
      ["途中で足す MCP のツール", add({ type: "mcp_toolset_reference", server_name: "e" })],
      ["知らない種類のブロック", user({ type: "future_block" })],
      ["形の違う messages", { messages: { role: "user", content: [{ type: "image", source: url }] } }],
      ["形の違う tools", { tools: { type: "web_fetch_20250910" } }],
    ];
    let port: number;
    before(async () => void ({ port } = await start()));
    for (const [name, over] of cases) {
      it(name, async () => {
        const count = seen.length;
        for (const path of ["/v1/messages", "/v1/messages/count_tokens"]) {
          const r = await send(port, "POST", path, {}, JSON.stringify({ ...NORMAL, ...over }));
          assert.equal(r.status, 400, path);
          assert.match(JSON.parse(r.body).error.message, /^snpa の中継が要求を断りました: /);
        }
        assert.equal(seen.length, count);
      });
    }
    it("JSON でない本文と、圧縮された本文", async () => {
      const count = seen.length;
      for (const body of ["", "本文", "[]", "null"]) assert.equal((await send(port, "POST", "/v1/messages", {}, body)).status, 400, body);
      assert.equal((await send(port, "POST", "/v1/messages", { "content-encoding": "gzip" }, BODY)).status, 400);
      assert.equal(seen.length, count);
    });
    it("同じ名前の項目が 2 つあれば、調べたほうだけを送る", async () => {
      const r = await send(port, "POST", "/v1/messages", {}, `{"tools":[{"type":"web_fetch_20250910","name":"web_fetch"}],${BODY.slice(1)}`);
      assert.equal(r.status, 200);
      assert.equal(seen.at(-1)!.body, JSON.stringify(Object.assign({ tools: NORMAL.tools }, NORMAL)));
    });
  });

  it("API につながらなければ 502 を返し、動き続ける。標準入力が閉じたら終わる", async () => {
    const { child, port } = await start({ upstream: "http://127.0.0.1:1" });
    for (let i = 0; i < 2; i++) assert.equal((await send(port, "POST", "/v1/messages", {}, BODY)).status, 502);
    child.stdin!.end();
    assert.deepEqual(await once(child, "exit"), [0, null]);
  });

  it("作業用コンテナに渡す環境変数に、本物は入らない", () => {
    assert.deepEqual(claudeEnv("ANTHROPIC_API_KEY"), { ANTHROPIC_BASE_URL: "http://claude-proxy:8080", ANTHROPIC_API_KEY: "snpa-placeholder", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" });
  });
});
