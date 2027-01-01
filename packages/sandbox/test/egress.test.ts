import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import net, { type AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { isSupportedDocker } from "../src/docker.js";
import { EGRESS_SOURCE } from "../src/egress.js";

describe("外への出口", () => {
  let reached = 0;
  const upstream = net.createServer((c) => {
    reached++;
    c.on("error", () => {});
    c.pipe(c); // 受け取ったものをそのまま返す
  });
  const targetPort = () => (upstream.address() as AddressInfo).port;
  const children: ReturnType<typeof spawn>[] = [];
  before(() => new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve)));
  after(() => {
    for (const c of children) c.kill();
    upstream.close();
  });

  /** コンテナの中と同じ渡し方で、ホストの Node.js で動かす。testLookup なら、localhost にもつなぐ */
  async function start(testLookup: boolean) {
    const child = spawn(process.execPath, ["--input-type=module", "-e", EGRESS_SOURCE], { stdio: ["pipe", "pipe", "inherit"] });
    children.push(child);
    // host を省くと、macOS では、同じ番号の 127.0.0.1 を使うほかのテストのサーバーにつながることがある
    child.stdin.write(`${JSON.stringify({ host: "127.0.0.1", port: 0, allowHosts: ["localhost"], targetPort: targetPort(), testLookup })}\n`);
    let output = "";
    child.stdout.setEncoding("utf8").on("data", (d) => (output += d));
    while (!/^ready \d+$/m.test(output)) await once(child.stdout, "data");
    return { child, port: Number(/^ready (\d+)/m.exec(output)![1]), output: () => output };
  }
  /** 送ってから相手が閉じるか、until が現れるまで読む */
  async function send(port: number, text: string, until?: string) {
    const c = net.connect(port, "127.0.0.1");
    c.write(text);
    let got = "";
    for await (const chunk of c.setEncoding("utf8")) {
      got += chunk;
      if (until && got.includes(until)) break;
    }
    return got;
  }

  it("許可した宛先には、CONNECT と一緒に届いた分も含めて、そのまま通す。大文字でも同じ", async () => {
    const { port } = await start(true);
    for (const host of ["localhost", "LOCALHOST"]) {
      assert.match(await send(port, `CONNECT ${host}:${targetPort()} HTTP/1.1\r\n\r\nhello`, "hello"), /^HTTP\/1\.1 200 [^]*\r\n\r\nhello$/);
    }
  });

  it("許可していない名前・ポート・方法は、つながずに断って記録する。形の違うものは、中身を記録しない", async () => {
    const { port, output } = await start(true);
    const before = reached;
    const p = targetPort();
    for (const target of [`127.0.0.1:${p}`, "localhost:1", `localhost.:${p}`, `a.localhost:${p}`, `user@localhost:${p}`, "localhost"]) {
      assert.match(await send(port, `CONNECT ${target} HTTP/1.1\r\n\r\n`), /^HTTP\/1\.1 403 /, target);
    }
    assert.match(await send(port, `GET http://localhost:${p}/x HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n`), /^HTTP\/1\.1 403 /);
    assert.equal(reached, before);
    assert.match(output(), new RegExp(`^denied 127\\.0\\.0\\.1:${p}$`, "m"));
    assert.match(output(), new RegExp(`^denied localhost:${p}$`, "m"));
    assert.match(output(), /^denied \?$/m);
    assert.doesNotMatch(output(), /user@/);
  });

  it("許可した名前でも、ホストや LAN のアドレスを指していればつながない。標準入力が閉じたら終わる", async () => {
    const { child, port, output } = await start(false);
    const before = reached;
    assert.match(await send(port, `CONNECT localhost:${targetPort()} HTTP/1.1\r\n\r\n`), /^HTTP\/1\.1 502 /);
    assert.equal(reached, before);
    assert.match(output(), /NOT_PUBLIC/);
    child.stdin!.end();
    assert.deepEqual(await once(child, "exit"), [0, null]);
  });

  it("外への通信を制限できない Docker を見分ける", () => {
    assert.deepEqual(["27.5.1", "28.0.0", "29.5.2", "", "dev"].map(isSupportedDocker), [false, true, true, false, false]);
  });
});
