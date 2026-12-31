/* テスト用の偽の npm レジストリ。自分が HTTPS の出口（CONNECT）になり、暗号を解いて応答する。外には何も送らない。
 * 認証情報の渡し方に依存しないよう、npm や pnpm の設定は、出口と証明書の扱いだけを変える。
 *
 *   node fake-registry.mjs <証明書の場所> <トークンの sha256> <要求の記録> [--status 403] -- <コマンド...>
 *
 * npm.pkg.github.com は @my-org/hello を、Bearer トークンがあるときだけ返す。
 * open.example.com は @other/open を、認証なしで返す。 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

const argv = process.argv.slice(2);
const split = argv.indexOf("--");
const [certs, tokenHash, log, ...options] = argv.slice(0, split);
const command = argv.slice(split + 1);
const refusal = options[0] === "--status" ? Number(options[1]) : 401;

/** ファイルを 1 つ持つ tar */
function tar(name, body) {
  const header = Buffer.alloc(512);
  const put = (text, at) => header.write(text, at);
  const octal = (n, at, size) => put(`${n.toString(8).padStart(size - 1, "0")}\0`, at);
  put(name, 0);
  octal(0o644, 100, 8);
  octal(0, 108, 8);
  octal(0, 116, 8);
  octal(body.length, 124, 12);
  octal(0, 136, 12);
  put("        ", 148);
  put("0", 156);
  put("ustar\x0000", 257);
  octal(header.reduce((a, b) => a + b, 0), 148, 7);
  const padded = Buffer.alloc(Math.ceil(body.length / 512) * 512);
  body.copy(padded);
  return Buffer.concat([header, padded, Buffer.alloc(1024)]);
}

const PACKAGES = { "npm.pkg.github.com": { name: "@my-org/hello", auth: true }, "open.example.com": { name: "@other/open", auth: false } };
for (const [host, p] of Object.entries(PACKAGES)) {
  p.tarball = gzipSync(tar("package/package.json", Buffer.from(JSON.stringify({ name: p.name, version: "1.0.0" }))));
  p.path = `/download/${p.name}/1.0.0/pkg.tgz`;
  p.document = {
    name: p.name,
    "dist-tags": { latest: "1.0.0" },
    versions: {
      "1.0.0": {
        name: p.name,
        version: "1.0.0",
        dist: { tarball: `https://${host}${p.path}`, integrity: `sha512-${createHash("sha512").update(p.tarball).digest("base64")}` },
      },
    },
  };
}

const respond = (req, res) => {
  const host = req.headers.host.split(":")[0];
  const p = PACKAGES[host];
  const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
  const allowed = !p?.auth || (token !== undefined && createHash("sha256").update(token).digest("hex") === tokenHash);
  const path = decodeURIComponent(req.url.split("?")[0]);
  const body = path === `/${p?.name}` ? Buffer.from(JSON.stringify(p.document)) : path === p?.path ? p.tarball : null;
  const status = !allowed ? refusal : body ? 200 : 404;
  appendFileSync(log, `${req.method} ${host}${path} ${status}\n`);
  res.writeHead(status, { "content-type": path === p?.path ? "application/octet-stream" : "application/json" });
  res.end(status === 200 ? body : JSON.stringify({ error: "refused" }));
};

const https = await import("node:https");
const server = https.createServer({ key: readFileSync(join(certs, "key.pem")), cert: readFileSync(join(certs, "cert.pem")) }, respond);
const proxy = http.createServer((_, res) => res.writeHead(403).end());
proxy.on("connect", (req, socket, head) => {
  socket.on("error", () => socket.destroy());
  if (!PACKAGES[req.url.split(":")[0]]) {
    appendFileSync(log, `CONNECT ${req.url} 403\n`);
    return socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
  }
  socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
  if (head.length > 0) socket.unshift(head);
  server.emit("connection", socket);
});
proxy.listen(0, "127.0.0.1", () => {
  const url = `http://127.0.0.1:${proxy.address().port}`;
  const env = {
    ...process.env,
    HTTP_PROXY: url, HTTPS_PROXY: url, http_proxy: url, https_proxy: url,
    npm_config_proxy: url, npm_config_https_proxy: url,
    npm_config_strict_ssl: "false", NODE_TLS_REJECT_UNAUTHORIZED: "0",
    npm_config_audit: "false", npm_config_fund: "false", npm_config_update_notifier: "false",
    // pnpm は、プロキシを通すと、ときどき TLS の途中で接続を切ってやり直す。再試行を止めると、その 1 回で失敗する
    npm_config_fetch_retries: "10", npm_config_fetch_retry_mintimeout: "50", npm_config_fetch_retry_maxtimeout: "200",
  };
  // pnpm 11 からは、npm_config_… を読まない
  for (const [name, value] of Object.entries(env)) if (/^npm_config_[a-z]/.test(name)) env[`p${name}`] ??= value;
  const child = spawn(command[0], command.slice(1), { env, stdio: "inherit" });
  child.on("error", (e) => {
    console.error(e.message);
    process.exit(127);
  });
  child.on("exit", (code) => process.exit(code ?? 1));
});
