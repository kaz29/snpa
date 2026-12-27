/* 中継用コンテナの中で動く本体（docs/impl-loop.md「認証情報の中継」）。`node -e` で渡すので、1 ファイルで依存なしに保つ。
 * 標準入力の 1 行目で設定 { host, port, upstream, header, value } を受け取り、標準入力が閉じたら終わる。 */
import http from "node:http";
import https from "node:https";

const ALLOWED = new Set(["POST /v1/messages", "POST /v1/messages/count_tokens", "HEAD /api/hello"]);
/** 作業用コンテナから来た認証情報と、接続ごとのヘッダーは渡さない */
const DROP = ["authorization", "x-api-key", "cookie", "proxy-authorization", "host", "connection"];

function serve({ host, upstream, header, value, port }) {
  const base = new URL(upstream);
  const client = base.protocol === "https:" ? https : http;
  const server = http.createServer((req, res) => {
    // 完全一致で比べる。`http://other/v1/messages` のような書き方も、ここで断る
    const path = req.url.split("?")[0];
    if (!ALLOWED.has(`${req.method} ${path}`)) {
      console.log(`中継しない要求を断りました: ${req.method} ${path.slice(0, 200)}`);
      res.writeHead(403).end();
      return;
    }
    const headers = { ...req.headers };
    for (const name of DROP) delete headers[name];
    if (path.startsWith("/v1/")) headers[header] = value;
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
    req.pipe(out);
  });
  server.requestTimeout = 0;
  server.listen(port, host, () => console.log(`ready ${server.address().port}`));
}

let text = "";
let started = false;
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  if (started) return;
  text += chunk;
  const end = text.indexOf("\n");
  if (end < 0) return;
  started = true;
  serve(JSON.parse(text.slice(0, end)));
  text = "";
});
// CLI が強制終了されても、認証情報を持ったまま残らない
process.stdin.on("end", () => process.exit(0));
