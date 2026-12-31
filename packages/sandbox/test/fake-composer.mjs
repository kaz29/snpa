/* テスト用の偽の GitHub API と Composer リポジトリ。自分が HTTPS の出口（CONNECT）になり、暗号を解いて応答する。外には何も送らない。
 * 認証情報の渡し方に依存しないよう、Composer の設定は変えず、出口だけを変える。証明書は、イメージの SSL_CERT_FILE で信用する。
 *
 *   node fake-composer.mjs <証明書の場所> <設定の base64> <要求の記録> -- <コマンド...>
 *
 * 設定は { accepts: { <host>: 認証情報の sha256 }, status: 断るときの状態 }。github.com の認証情報は、api.github.com で使う。
 * repo.example.com（HTTP Basic）は acme/basic、second.example.com（HTTP Basic）は acme/second、
 * packages.example.com（Bearer）は acme/bearer、open.example.com（認証なし）は acme/open を配る。
 * api.github.com は、非公開の acme/private（タグ 1.0.0）を持つ。本体は codeload.github.com に転送する。 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { join } from "node:path";
import { crc32 } from "node:zlib";

const argv = process.argv.slice(2);
const split = argv.indexOf("--");
const [certs, encoded, log] = argv.slice(0, split);
const command = argv.slice(split + 1);
const { accepts, status: refusal = 401 } = JSON.parse(Buffer.from(encoded, "base64").toString());

/** 圧縮しない zip */
function zip(files) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const [file, body] = [Buffer.from(name), Buffer.from(text)];
    const common = Buffer.alloc(26);
    common.writeUInt16LE(10, 0);
    common.writeUInt16LE(0x21, 8); // 1980-01-01
    common.writeUInt32LE(crc32(body), 10);
    common.writeUInt32LE(body.length, 14);
    common.writeUInt32LE(body.length, 18);
    common.writeUInt16LE(file.length, 22);
    const local = Buffer.concat([Buffer.from("PK\x03\x04"), common, file, body]);
    const entry = Buffer.alloc(46);
    entry.write("PK\x01\x02", 0);
    entry.writeUInt16LE(20, 4);
    common.copy(entry, 6);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, file);
    locals.push(local);
    offset += local.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.write("PK\x05\x06", 0);
  end.writeUInt16LE(central.length / 2, 8);
  end.writeUInt16LE(central.length / 2, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

const manifest = (name) => JSON.stringify({ name, version: "1.0.0" });
const REPOSITORIES = {
  "repo.example.com": { name: "acme/basic", scheme: "Basic" },
  "second.example.com": { name: "acme/second", scheme: "Basic" },
  "packages.example.com": { name: "acme/bearer", scheme: "Bearer" },
  "open.example.com": { name: "acme/open", scheme: null },
};
const SHA = "0123456789abcdef0123456789abcdef01234567";
const API = "https://api.github.com/repos/acme/private";
const HOSTS = [...Object.keys(REPOSITORIES), "api.github.com", "codeload.github.com"];

const sha256 = (text) => createHash("sha256").update(text).digest("hex");
/** Authorization の値を、設定の sha256 と比べる形にする。Basic は「ユーザー名:パスワード」 */
function credential(header = "", schemes) {
  const [scheme, value = ""] = header.split(" ");
  if (!schemes.includes(scheme)) return null;
  return sha256(scheme === "Basic" ? Buffer.from(value, "base64").toString() : value);
}

function github(path, req) {
  if (credential(req.headers.authorization, ["token", "Bearer"]) !== accepts["github.com"]) {
    // 本物は、読む権限の無い非公開リポジトリに 404 を返す。ここでは、テストが指定した状態を返す
    return { status: refusal, body: { message: refusal === 404 ? "Not Found" : "Bad credentials" } };
  }
  const repo = "/repos/acme/private";
  if (path === repo) {
    return { body: {
      name: "private", full_name: "acme/private", owner: { login: "acme" }, private: true, default_branch: "main", has_issues: false, archived: false,
      html_url: "https://github.com/acme/private", clone_url: "https://github.com/acme/private.git", ssh_url: "git@github.com:acme/private.git",
    } };
  }
  // タグの一覧は、Composer の版によって取り方が違う
  if (path === `${repo}/tags`) return { body: [{ name: "1.0.0", commit: { sha: SHA } }] };
  if (path === `${repo}/git/refs/tags`) return { body: [{ ref: "refs/tags/1.0.0", object: { sha: SHA, type: "commit" } }] };
  if (path === `${repo}/git/refs/heads`) return { body: [{ ref: "refs/heads/main", object: { sha: SHA, type: "commit" } }] };
  if (path === `${repo}/contents/composer.json`) return { body: { encoding: "base64", content: Buffer.from(manifest("acme/private")).toString("base64") } };
  if (path === `${repo}/commits/${SHA}`) return { body: { sha: SHA, commit: { committer: { date: "2026-01-01T00:00:00Z" } } } };
  if (path === `${repo}/zipball/${SHA}`) return { status: 302, headers: { location: `https://codeload.github.com/acme/private/legacy.zip/${SHA}?token=signed` }, body: {} };
  return { status: 404, body: { message: "Not Found" } };
}

function respond(host, path, req) {
  if (host === "api.github.com") return github(path, req);
  if (host === "codeload.github.com") {
    return req.url.includes("token=signed") ? { body: zip({ "acme-private-0123456/composer.json": manifest("acme/private") }) } : { status: 404, body: {} };
  }
  const { name, scheme } = REPOSITORIES[host];
  if (scheme && credential(req.headers.authorization, [scheme]) !== accepts[host]) return { status: refusal, body: { message: "refused" } };
  if (path === "/packages.json") {
    return { body: { packages: { [name]: { "1.0.0": { name, version: "1.0.0", dist: { type: "zip", url: `https://${host}/dist/pkg.zip`, reference: SHA } } } } } };
  }
  if (path === "/dist/pkg.zip") return { body: zip({ "composer.json": manifest(name) }) };
  return { status: 404, body: {} };
}

const server = https.createServer({ key: readFileSync(join(certs, "key.pem")), cert: readFileSync(join(certs, "cert.pem")) }, (req, res) => {
  const host = req.headers.host.split(":")[0];
  const path = decodeURIComponent(req.url.split("?")[0]);
  const { status = 200, headers = {}, body } = respond(host, path, req);
  appendFileSync(log, `${req.method} ${host}${path} ${status}\n`);
  const data = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
  res.writeHead(status, { "content-type": Buffer.isBuffer(body) ? "application/zip" : "application/json", "content-length": data.length, ...headers });
  res.end(data);
});
const proxy = http.createServer((_, res) => res.writeHead(403).end());
proxy.on("connect", (req, socket, head) => {
  socket.on("error", () => socket.destroy());
  const allowed = HOSTS.includes(req.url.split(":")[0]);
  appendFileSync(log, `CONNECT ${req.url} ${allowed ? 200 : 403}\n`);
  if (!allowed) return socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
  socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
  if (head.length > 0) socket.unshift(head);
  server.emit("connection", socket);
});
proxy.listen(0, "127.0.0.1", () => {
  const url = `http://127.0.0.1:${proxy.address().port}`;
  const env = { ...process.env, HTTP_PROXY: url, HTTPS_PROXY: url, http_proxy: url, https_proxy: url };
  const child = spawn(command[0], command.slice(1), { env, stdio: "inherit" });
  child.on("error", (e) => {
    console.error(e.message);
    process.exit(127);
  });
  child.on("exit", (code) => process.exit(code ?? 1));
});
