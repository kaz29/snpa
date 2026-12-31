import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { HELPER_IMAGE } from "../src/helper-container.js";
import { cleanUp, failsWith, HOSTILE_PATH, ids, IMAGE, noDocker, prepare, sh } from "./container-helpers.js";

describe("Sandbox（実際の Docker）", { skip: noDocker }, () => {
  after(cleanUp);

  it("ホストの UID で動き、作業ファイルと volume には書け、.git には書けない", async () => {
    const p = prepare();
    const s = await p.start();
    const r = await s.exec("id -u; touch new node_modules/x /cache/x $HOME/x && echo ok; echo evil > .git/hooks/pre-commit; echo x >> .git/config; mv .git g; grep CapEff /proc/self/status");
    assert.match(r.tail, new RegExp(`^${process.getuid!()}$`, "m"));
    assert.match(r.tail, /^ok$/m);
    assert.match(r.tail, /CapEff:\s+0+$/m);
    assert.equal(existsSync(join(p.workdir, ".git/hooks/pre-commit")), false);
    assert.ok(existsSync(join(p.workdir, ".git/HEAD")));
    assert.ok(existsSync(join(p.workdir, "new")));
    assert.equal(existsSync(join(p.workdir, "node_modules/x")), false, "依存は volume に置く");
    await s.remove();
    assert.deepEqual(ids(p.key, "ps"), []);
  });

  it("環境変数は指定したコマンドにだけ渡す", async () => {
    const p = prepare();
    const s = await p.start();
    assert.equal((await s.exec("echo [$SNPA_TEST_VALUE]", { env: { SNPA_TEST_VALUE: "v1" } })).tail, "[v1]");
    assert.equal((await s.exec("echo [$SNPA_TEST_VALUE]")).tail, "[]");
    await s.remove();
  });

  it("時間切れなら timedOut で返し、再起動すると残ったプロセスが止まる。volume と中継への経路は残る", async () => {
    const p = prepare();
    const s = await p.start();
    const r = await s.exec("echo begin; touch /cache/kept; while true; do date +%s%N > tick; sleep 0.1; done", { timeoutMs: 1_500 });
    assert.deepEqual([r.timedOut, r.tail], [true, "begin"]);
    await s.restart();
    const tick = () => readFileSync(join(p.workdir, "tick"), "utf8");
    const before = tick();
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(tick(), before);
    assert.match((await s.exec("ls /cache/kept; wget -S -O- http://claude-proxy:8080/v1/models 2>&1")).tail, /kept[^]*403 Forbidden/);
    assert.equal((await s.exec("seq 100", { tailLines: 50 })).tail.split("\n").length, 50);
    await s.remove();
  });

  it("HOME に置いた偽の sh と sleep は、CLI の実行にも再起動にも使われない", async () => {
    const p = prepare({ env: { PATH: HOSTILE_PATH } });
    const s = await p.start();
    const fake = (name: string, body: string) => `printf '%s\\n' '#!/bin/busybox sh' '${body}' > ~/.local/bin/${name} && chmod +x ~/.local/bin/${name}`;
    const placed = await s.exec(`mkdir -p ~/.local/bin && ${fake("sh", "echo fake-sh")} && ${fake("sleep", "touch /work/fake-sleep-ran; exec /bin/busybox sleep \"$@\"")}`);
    assert.equal(placed.code, 0, placed.tail);
    const r = await s.exec("echo real; exit 3");
    assert.deepEqual([r.code, r.tail], [3, "real"]);
    await s.restart();
    assert.equal((await s.exec("echo again")).tail, "again");
    assert.equal(existsSync(join(p.workdir, "fake-sleep-ran")), false, "再起動で偽の sleep が動かない");
    await s.remove();
  });

  it("中継: 作業用コンテナから届き、許した要求だけを通す。本物の認証情報は docker inspect にも出ず、標準入力が閉じたら終わる", async () => {
    const p = prepare();
    const s = await p.start();
    const r = await s.exec("wget -S -O- http://claude-proxy:8080/v1/models 2>&1; env");
    assert.match(r.tail, /403 Forbidden/);
    assert.doesNotMatch(r.tail, /dummy-token/);
    // 外側のネットワークにいる無関係のコンテナからは使えない
    for (const name of ["proxy", "egress"]) {
      const ip = sh("docker", ["inspect", "--format", "{{.NetworkSettings.Networks.bridge.IPAddress}}", `snpa-${name}-${p.key}`]);
      assert.match(ip, /^\d+\./);
      const other = spawnSync("docker", ["run", "--rm", "--network", "bridge", IMAGE, "wget", "-T", "3", "-O-", `http://${ip}:8080/`], { encoding: "utf8" });
      assert.match(other.stderr, /refused/);
    }
    const all = ids(p.key, "ps");
    assert.equal(all.length, 3);
    assert.doesNotMatch(sh("docker", ["inspect", ...all]), /dummy-token/);
    const proxy = `snpa-proxy-${p.key}`;
    const state = () => sh("docker", ["inspect", "--format", "{{.State.Running}}", proxy]);
    assert.equal(state(), "true");
    (s as unknown as { stopProxy: () => void }).stopProxy(); // CLI が落ちたときと同じく、標準入力を閉じる
    const deadline = Date.now() + 10_000;
    while (state() === "true" && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    assert.equal(state(), "false");
    await s.remove();
    assert.deepEqual([ids(p.key, "ps"), ids(p.key, "network")], [[], []]);
  });

  it("中継か出口が落ちたら、実行中のコマンドを打ち切り、再試行できる失敗にする", async () => {
    assert.match(HELPER_IMAGE, /@sha256:[0-9a-f]{64}$/);
    for (const kind of ["proxy", "egress"]) {
      const p = prepare();
      const s = await p.start();
      try {
        const down = (e: unknown) => failsWith("PROXY_FAILED")(e) && (e as { retryable: boolean }).retryable && /実行中に止まりました/.test((e as Error).message);
        const begin = Date.now();
        const running = assert.rejects(kind === "proxy" ? s.execFile(["/bin/sleep", "60"], { input: "" }) : s.exec("sleep 60"), down);
        sh("docker", ["kill", `snpa-${kind}-${p.key}`]);
        await running;
        assert.ok(Date.now() - begin < 20_000);
        await assert.rejects(s.exec("true"), down, "後のコマンドも実行しない");
      } finally {
        await s.remove();
      }
    }
  });

  it("外への通信: 許可した宛先にだけ、出口を通して届く。直接は、外・ホスト・名前解決のどれも届かない", async () => {
    // ホストで待ち受け、届いたかどうかを確かめる。Linux ではブリッジのアドレスからも届きうるので、すべてで待つ
    let reached = 0;
    const server = createServer((c) => (reached++, c.destroy())).listen(0, "0.0.0.0");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    const lan = Object.values(networkInterfaces()).flat().find((i) => i?.family === "IPv4" && !i.internal)?.address ?? "192.168.65.254";
    const p = prepare({ allowHosts: ["registry.npmjs.org"] });
    const s = await p.start();
    try {
      const connect = async (host: string, target: number) => (await s.exec(`nc -w 3 ${host} ${target} </dev/null`)).code;
      const subnet = sh("docker", ["network", "inspect", "--format", "{{(index .IPAM.Config 0).Subnet}}", `snpa-net-${p.key}`]);
      const gateway = subnet.replace(/\.\d+\/\d+$/, ".1");
      for (const host of ["host.docker.internal", "192.168.65.254", "172.17.0.1", gateway, lan]) assert.notEqual(await connect(host, port), 0, host);
      assert.equal(reached, 0);
      assert.notEqual(await connect("1.1.1.1", 443), 0);
      assert.notEqual((await s.exec("nslookup -timeout=2 registry.npmjs.org")).code, 0, "名前に載せて送り出せない");

      const via = async (target: string) => (await s.exec(`printf 'CONNECT ${target} HTTP/1.1\\r\\n\\r\\n' | nc -w 10 egress-proxy 8080 | head -1; exit 1`)).tail;
      assert.match(await via("registry.npmjs.org:443"), /^HTTP\/1\.1 200 /);
      for (const target of ["example.com:443", "registry.npmjs.org:80", `${lan}:${port}`]) {
        const tail = await via(target);
        assert.match(tail, /^HTTP\/1\.1 403 /);
        assert.ok(tail.includes(`断りました: ${target}（`), tail);
        await via(target);
      }
      assert.equal(p.warnings.length, 3, "同じ宛先は 1 回だけ知らせる");
      assert.equal(reached, 0);
    } finally {
      server.close();
      await s.remove();
    }
  });

  it("setup が許可していない宛先に通信して失敗したら、宛先と直し方を出す", async () => {
    const p = prepare({ setup: ["wget -T 5 -O- http://registry.example.com/x"] });
    await assert.rejects(p.start(), (e: Error) => failsWith("SETUP_FAILED")(e) && /registry\.example\.com:80（.*allowHosts/.test(e.message));
    assert.deepEqual([ids(p.key, "ps"), ids(p.key, "network")], [[], []]);
  });

  it("メモリとプロセス数に上限を付け、達したら失敗の説明に書く", async () => {
    const p = prepare({ limits: { memory: "64m", pids: 64 } });
    const s = await p.start();
    try {
      const limits = (name: string) => sh("docker", ["inspect", "--format", "{{.HostConfig.Memory}} {{.HostConfig.MemorySwap}} {{.HostConfig.PidsLimit}}", name]);
      const mb = 1024 * 1024;
      assert.equal(limits(s.name), `${64 * mb} ${64 * mb} 64`, "swap は使わせない");
      for (const kind of ["proxy", "egress"]) assert.equal(limits(`snpa-${kind}-${p.key}`), `${256 * mb} ${256 * mb} 128`);

      const eat = "tail -c 200000000 /dev/zero | tail -c 200000000 > /dev/null";
      const oom = await s.exec(`set -o pipefail; ${eat}`);
      assert.notEqual(oom.code, 0);
      assert.match(oom.tail, /作業用コンテナがメモリの上限（64m）に達し.*limits\.memory/);
      const fork = await s.exec("for i in $(seq 100); do sleep 5 > /dev/null 2>&1 & done; wait");
      const raw = spawnSync("docker", ["exec", s.name, "/bin/cat", "/sys/fs/cgroup/pids.events"], { encoding: "utf8" });
      assert.notEqual(fork.code, 0);
      assert.match(fork.tail, /作業用コンテナがプロセス数の上限（64）に達し.*limits\.pids/, `${fork.tail}\n回数の読み取り: ${raw.status} ${raw.stdout}${raw.stderr}`);
      await s.restart();
      assert.doesNotMatch((await s.exec("echo ふつうの失敗; exit 1")).tail, /上限/, "前のコマンドで達したことは書かない");
      const claude = await s.execFile(["/bin/sh", "-c", `set -o pipefail; ${eat}`], { input: "" });
      assert.match(claude.tail, /メモリの上限/);
    } finally {
      await s.remove();
    }
  });
});
