/* 中継用コンテナの中で動く本体（docs/impl-loop.md「認証情報の中継」）。`node -e` で渡すので、1 ファイルで依存なしに保つ。
 * 標準入力の 1 行目で設定 { host, port, upstream, header, value } を受け取り、標準入力が閉じたら終わる。 */
import http from "node:http";
import https from "node:https";

const ALLOWED = new Set(["POST /v1/messages", "POST /v1/messages/count_tokens", "HEAD /api/hello"]);
/** 作業用コンテナから来た認証情報と、接続ごとのヘッダーは渡さない */
const DROP = ["authorization", "x-api-key", "cookie", "proxy-authorization", "host", "connection"];

/* API は、本文の指定によって URL の取得や MCP サーバーへの接続を行い、allowHosts の外と通信する（docs/egress.md「中継の本文の検査」）。
 * 指定の方法は増えていくので、知っている形だけを通す。どれも Claude CLI が使うものと、外と通信しないもの。 */
const FIELDS = new Set([
  "model", "messages", "system", "tools", "tool_choice", "metadata", "max_tokens", "thinking", "context_management",
  "output_config", "output_format", "stream", "temperature", "top_p", "top_k", "stop_sequences", "service_tier", "speed", "cache_control",
]);
const BLOCKS = new Set([
  "text", "thinking", "redacted_thinking", "tool_use", "tool_result", "tool_reference", "image", "document", "search_result", "compaction",
  "tool_addition", "tool_removal",
]);
/** file はアップロード済みのファイル、url は API が取得しに行くもの */
const SOURCES = new Set(["base64", "text", "content"]);
/** API が受け付ける本文の上限は 32 MB */
const MAX_BODY = 40 * 1024 * 1024;

class Refused extends Error {}
const refuse = (what, value) => {
  throw new Refused(value === undefined ? what : `${what}: ${JSON.stringify(value)?.slice(0, 200)}`);
};
const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

function checkTools(tools) {
  if (!Array.isArray(tools)) refuse("tools の形が不正です");
  for (const t of tools) {
    if (!isObject(t)) refuse("tools の形が不正です");
    // 種類の無いものと custom は、呼び出し側が動かすツール。それ以外は API の側で動くものがある
    if (t.type !== undefined && t.type !== "custom") refuse("通さない種類のツールです", t.type);
  }
}

/** 文字列か、ブロックの配列 */
function checkContent(content) {
  if (content === undefined || typeof content === "string") return;
  if (!Array.isArray(content)) refuse("本文のブロックの形が不正です");
  for (const b of content) {
    if (!isObject(b)) refuse("本文のブロックの形が不正です");
    if (!BLOCKS.has(b.type)) refuse("通さない種類のブロックです", b.type);
    if (b.type === "image" || b.type === "document") {
      if (!isObject(b.source) || !SOURCES.has(b.source.type)) refuse("通さない取得元です", b.source?.type);
      if (b.source.type === "content") checkContent(b.source.content);
    }
    if (b.type === "tool_result" || b.type === "search_result") checkContent(b.content);
    if (b.type === "tool_addition" || b.type === "tool_removal") {
      if (b.tool?.type === "tool_definition") checkTools([b.tool.definition]);
      else if (b.tool?.type !== "tool_reference") refuse("通さないツールの指定です", b.tool?.type);
    }
  }
}

/** 調べた本文を返す。通さないものがあれば Refused を投げる */
function inspect(text) {
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    refuse("本文が JSON ではありません");
  }
  if (!isObject(body)) refuse("本文がオブジェクトではありません");
  for (const key of Object.keys(body)) if (!FIELDS.has(key)) refuse("通さない項目です", key);
  if (body.tools !== undefined) checkTools(body.tools);
  checkContent(body.system);
  if (!Array.isArray(body.messages)) refuse("messages の形が不正です");
  for (const m of body.messages) {
    if (!isObject(m)) refuse("messages の形が不正です");
    checkContent(m.content);
  }
  // 受け取った文字列は送らない。同じ名前の項目が 2 つあるときなど、API と読み方が違うと検査をすり抜ける
  return JSON.stringify(body);
}

async function readBody(req) {
  // 圧縮されていると中身を調べられない
  if ((req.headers["content-encoding"] ?? "identity") !== "identity") refuse("圧縮された本文は通しません");
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) refuse("本文が大きすぎます");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function serve({ host, upstream, header, value, port }) {
  const base = new URL(upstream);
  const client = base.protocol === "https:" ? https : http;
  const server = http.createServer(async (req, res) => {
    // 完全一致で比べる。`http://other/v1/messages` のような書き方も、ここで断る
    const path = req.url.split("?")[0];
    if (!ALLOWED.has(`${req.method} ${path}`)) {
      console.log(`中継しない要求を断りました: ${req.method} ${path.slice(0, 200)}`);
      res.writeHead(403).end();
      return;
    }
    const headers = { ...req.headers };
    for (const name of DROP) delete headers[name];
    let body;
    if (path.startsWith("/v1/")) {
      try {
        body = inspect(await readBody(req));
      } catch (e) {
        if (!(e instanceof Refused)) return void res.destroy(); // 呼び出し側が途中で切った
        const message = `snpa の中継が要求を断りました: ${e.message}`;
        console.log(message);
        // API のエラーと同じ形で返す。400 なら Claude CLI はやり直さず、理由を出して終わる
        res.writeHead(400, { "content-type": "application/json", connection: "close" });
        res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message } }));
        return;
      }
      delete headers["transfer-encoding"];
      headers["content-length"] = Buffer.byteLength(body);
      headers[header] = value;
    }
    const out = client.request(new URL(base), { method: req.method, path: req.url, headers }, (r) => {
      res.writeHead(r.statusCode, r.headers);
      r.on("error", () => res.destroy());
      r.pipe(res);
    });
    out.on("error", (e) => {
      if (res.destroyed) return; // 呼び出し側が先に切った
      console.log(`API に接続できません: ${e.code ?? e.message}`);
      if (res.headersSent) res.destroy();
      else res.writeHead(502).end();
    });
    res.on("close", () => out.destroy());
    if (res.destroyed) out.destroy(); // 本文を調べている間に切られた
    else out.end(body);
  });
  server.requestTimeout = 0;
  server.listen(port, host, () => console.log(`ready ${server.address().port}`));
}

// 途中で止まったとき、どこまで進んだかを CLI がエラーに書く
console.log("started");
let text = "";
let started = false;
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  if (started) return;
  text += chunk;
  const end = text.indexOf("\n");
  if (end < 0) return;
  started = true;
  console.log("configured");
  serve(JSON.parse(text.slice(0, end)));
  text = "";
});
// CLI が強制終了されても、認証情報を持ったまま残らない
process.stdin.on("end", () => process.exit(0));
