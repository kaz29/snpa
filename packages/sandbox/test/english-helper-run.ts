/** テスト用: 中継と出口を起動して、断られる要求などを送り、返った文とログの行を JSON で出す（docker は偽物） */
import { readFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { startEgress } from "../src/egress.js";
import { startProxy } from "../src/proxy.js";

const port = () => Number(readFileSync(join(process.env.FAKE_DOCKER_DIR!, "port"), "utf8"));
const lines: string[] = [];
const replies: Record<string, string> = {};
const denied: string[] = [];
const options = { name: "x", network: "x", labels: [], signal: new AbortController().signal, onLine: (l: string) => lines.push(l), onDown: () => {} };
const until = async (done: () => boolean) => {
  for (let i = 0; i < 400 && !done(); i++) await sleep(25);
};

const send = (method: string, path: string, body = "", headers: http.OutgoingHttpHeaders = {}) =>
  new Promise<string>((resolve, reject) => {
    const q = http.request({ host: "127.0.0.1", port: port(), method, path, headers }, (r) => {
      let text = "";
      r.setEncoding("utf8").on("data", (d) => (text += d));
      r.on("end", () => resolve(text));
    });
    q.on("error", reject);
    q.end(body);
  });

const stopProxy = await startProxy({ ...options, auth: "CLAUDE_CODE_OAUTH_TOKEN" });
const url = { type: "url", url: "https://x.test" };
const bodies: Record<string, unknown> = {
  notObject: [],
  field: { future: 1, messages: [] },
  tools: { tools: {}, messages: [] },
  tool: { tools: [1], messages: [] },
  toolType: { tools: [{ type: "web_fetch" }], messages: [] },
  content: { system: 1, messages: [] },
  block: { system: [1], messages: [] },
  blockType: { system: [{ type: "future" }], messages: [] },
  source: { system: [{ type: "image", source: url }], messages: [] },
  toolAddition: { system: [{ type: "tool_addition", tool: { type: "mcp" } }], messages: [] },
  messages: { messages: {} },
  message: { messages: [1] },
};
for (const [name, body] of Object.entries(bodies)) replies[name] = await send("POST", "/v1/messages", JSON.stringify(body));
replies.notJson = await send("POST", "/v1/messages", "{");
replies.compressed = await send("POST", "/v1/messages", "{}", { "content-encoding": "gzip" });
await send("GET", "/v1/models");
await send("HEAD", "/api/hello");
await until(() => lines.length >= Object.keys(replies).length + 2);
stopProxy();

const proxyLines = lines.splice(0);
const stopEgress = await startEgress({ ...options, allowHosts: ["localhost"], onDenied: (t) => denied.push(t) });
const connect = (target: string) =>
  new Promise<void>((resolve) => {
    const socket = net.connect(port(), "127.0.0.1", () => socket.write(`CONNECT ${target} HTTP/1.1\r\n\r\n`));
    socket.on("data", () => {}).on("close", () => resolve());
  });
await connect("other.test:443");
await connect("localhost:443");
await until(() => lines.length > 0 && denied.length > 0);
stopEgress();

process.stdout.write(JSON.stringify({ replies, proxyLines, egressLines: lines, denied }), () => process.exit(0));
