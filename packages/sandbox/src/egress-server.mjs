/* 外への出口になるコンテナの中で動く本体（docs/egress.md）。`node -e` で渡すので、1 ファイルで依存なしに保つ。
 * 標準入力の 1 行目で設定 { host, port, lang, allowHosts } を受け取り、標準入力が閉じたら終わる。
 * HTTP プロキシの CONNECT だけを受け、許可した名前の 443 番につなぐ。暗号は解かないので、中身は見えない。 */
import dns from "node:dns";
import http from "node:http";
import net from "node:net";

/** 設定の lang で決まる。@snpa/common は import できない */
let lang = "ja";
const t = (ja, en) => (lang === "en" ? en : ja);

/** 外の宛先として認めない IPv4。ホスト、LAN、Docker のネットワークなど */
const INTERNAL = new net.BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 3],
]) INTERNAL.addSubnet(address, prefix, "ipv4");
/** 外の宛先として認める IPv6。ただし、中に IPv4 のアドレスを埋め込む形は除く */
const GLOBAL6 = new net.BlockList();
GLOBAL6.addSubnet("2000::", 3, "ipv6");
const EMBEDDED6 = new net.BlockList();
EMBEDDED6.addSubnet("2002::", 16, "ipv6");
EMBEDDED6.addSubnet("2001::", 32, "ipv6");

const isPublic = ({ address, family }) =>
  family === 6 ? GLOBAL6.check(address, "ipv6") && !EMBEDDED6.check(address, "ipv6") : !INTERNAL.check(address, "ipv4");

/** 名前を調べ、外のアドレスだけを返す。調べた結果にそのままつなぐので、後から別のアドレスに変えられない */
const lookup = (host, opts, callback) =>
  dns.lookup(host, { ...opts, all: true }, (e, found) => {
    if (e) return callback(e);
    const usable = found.filter(isPublic);
    if (usable.length === 0) return callback(Object.assign(new Error(t("外のアドレスではありません", "not a public address")), { code: "NOT_PUBLIC" }));
    if (opts.all) callback(null, usable);
    else callback(null, usable[0].address, usable[0].family);
  });

/** CLI が読む。作業用コンテナが決めた文字列なので、名前の形をしていなければ中身を出さない */
const deny = (target) => console.log(`denied ${/^[a-z0-9._-]{1,253}(:\d{1,5})?$/.test(target) ? target : "?"}`);

/** targetPort と testLookup は、このファイルのテストのためのもの */
function serve({ host: listenHost, port, allowHosts, targetPort = 443, testLookup = false }) {
  const allowed = new Set(allowHosts.map((h) => `${h}:${targetPort}`));
  // 暗号化していない http:// の要求は通さない
  const server = http.createServer((req, res) => {
    let target = "?";
    try {
      const url = new URL(req.url);
      target = `${url.hostname}:${url.port || 80}`;
    } catch {}
    deny(target);
    res.writeHead(403, { "content-type": "text/plain" }).end("snpa: only HTTPS to allowed hosts is permitted\n");
  });
  server.on("connect", (req, client, head) => {
    client.on("error", () => client.destroy());
    const refuse = (status, reason) => client.end(`HTTP/1.1 ${status}\r\ncontent-type: text/plain\r\nconnection: close\r\n\r\nsnpa: ${reason}\n`);
    const target = req.url.toLowerCase();
    if (!allowed.has(target)) {
      deny(target);
      return refuse("403 Forbidden", "host is not allowed");
    }
    const host = target.slice(0, target.lastIndexOf(":"));
    const out = net.connect({ host, port: targetPort, lookup: testLookup ? undefined : lookup });
    let connected = false;
    out.on("connect", () => {
      connected = true;
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) out.write(head);
      out.pipe(client);
      client.pipe(out);
    });
    out.on("error", (e) => {
      if (connected || client.destroyed) return client.destroy();
      console.log(t(`${target} に接続できません: ${e.code ?? e.message}`, `Cannot connect to ${target}: ${e.code ?? e.message}`));
      refuse("502 Bad Gateway", "cannot connect");
    });
    client.on("close", () => out.destroy());
    out.on("close", () => connected && client.destroy());
  });
  server.listen(port, listenHost, () => console.log(`ready ${server.address().port}`));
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
  const config = JSON.parse(text.slice(0, end));
  lang = config.lang;
  serve(config);
});
process.stdin.on("end", () => process.exit(0));
