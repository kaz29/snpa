import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { cleanRun } from "../src/clean.js";
import { anonymousVolumes, cleanUp, failsWith, ids, IMAGE, noDocker, prepare, prepareAnalysis, REDIS, redis, sh, volumeExists } from "./container-helpers.js";

const services = { redis: REDIS };
const ok = (out: Record<string, unknown>) => JSON.stringify({ is_error: false, structured_output: out });

describe("付随サービス（実際の Docker と Redis）", { skip: noDocker }, () => {
  after(cleanUp);

  it("サービスにも上限を付け、メモリの上限で止まったら理由に書く", async () => {
    // 1 回目の ready で、サービスの主プロセスにメモリを使い切らせる
    const ready = `redis-cli eval "for i=1,200 do redis.call('set',i,string.rep('x',1000000)) end" 0`;
    const p = prepare({ services: { redis: { image: REDIS.image, ready, limits: { memory: "64m", pids: 100 } } } });
    await assert.rejects(p.start(), (e: Error) => failsWith("SERVICE_FAILED")(e) && /メモリの上限（64m）に達し.*services\.redis\.limits\.memory/.test(e.message));

    const q = prepare({ services });
    const s = await q.start();
    try {
      assert.equal(sh("docker", ["inspect", "--format", "{{.HostConfig.Memory}} {{.HostConfig.MemorySwap}} {{.HostConfig.PidsLimit}}", `snpa-svc-${q.key}-redis`]), "2147483648 2147483648 512");
    } finally {
      await s.remove();
    }
  });

  it("強制終了されたのに Docker がメモリ不足と記録していなければ、上限に達した可能性として書く", async () => {
    const p = prepare({ services: { redis: { ...REDIS, ready: "false" } } });
    const container = `snpa-svc-${p.key}-redis`;
    const failed = assert.rejects(p.start(), (e: Error) => failsWith("SERVICE_FAILED")(e) && /終了コード 137[^]*メモリの上限（2g）に達した可能性.*services\.redis\.limits\.memory/.test(e.message));
    let pending = true;
    void failed.catch(() => {}).finally(() => (pending = false)); // 起動の前に失敗したら、止める相手はもう現れない
    while (pending && spawnSync("docker", ["kill", container], { stdio: "ignore" }).status !== 0) await new Promise((r) => setTimeout(r, 100));
    await failed;
  });

  it("setup の後に起動し、名前でつながる。権限は決めた分だけで、外には出られず、ポートも公開しない", async () => {
    const p = prepare({ setup: ["! nslookup redis"], services: { ...services, "cache-2": { ...REDIS, env: { GREETING: "a b=c" } } } });
    const s = await p.start();
    try {
      for (const host of ["redis", "cache-2"]) assert.match((await s.exec(redis("PING", host))).tail, /^\+PONG/);
      assert.match((await s.exec("echo $NO_PROXY; echo $no_proxy")).tail, /^(localhost,.*,claude-proxy,redis,cache-2)\n\1$/);
      const name = `snpa-svc-${p.key}-cache-2`;
      const [c] = JSON.parse(sh("docker", ["inspect", name]));
      assert.deepEqual([c.HostConfig.CapDrop, c.HostConfig.CapAdd.map((x: string) => x.replace("CAP_", "")).sort()], [["ALL"], ["CHOWN", "DAC_OVERRIDE", "FOWNER", "SETGID", "SETUID"]]);
      assert.ok(c.HostConfig.SecurityOpt.some((o: string) => o.startsWith("no-new-privileges")));
      assert.deepEqual([c.HostConfig.PortBindings ?? {}, Object.keys(c.NetworkSettings.Networks), c.HostConfig.Binds], [{}, [`snpa-net-${p.key}`], null]);
      assert.ok(c.Config.Env.includes("GREETING=a b=c"));
      assert.throws(() => sh("docker", ["exec", name, "nc", "-w", "3", "1.1.1.1", "443"]));
    } finally {
      await s.remove();
    }
  });

  it("作り直すとデータと匿名 volume が消え、同じ名前でつながる。何も実行していなければ作り直さない", async () => {
    const p = prepare({ services });
    const s = await p.start();
    const name = `snpa-svc-${p.key}-redis`;
    const id = () => sh("docker", ["inspect", "--format", "{{.Id}}", name]);
    const first = id();
    await s.restart();
    await s.resetServices();
    assert.equal(id(), first);
    const volumes = anonymousVolumes(name);
    assert.equal(volumes.length, 1);

    assert.match((await s.exec(redis("SET k v"))).tail, /^\+OK/);
    await s.resetServices();
    assert.notEqual(id(), first);
    assert.match((await s.exec(redis("GET k"))).tail, /^\$-1/);
    assert.equal(volumeExists(volumes[0]!), false);

    const last = anonymousVolumes(name);
    await s.remove();
    assert.deepEqual([ids(p.key, "ps"), ids(p.key, "network"), last.map(volumeExists)], [[], [], [false]]);
  });

  it("強制終了で残ったコンテナと匿名 volume を、次の起動と clean で消す", async () => {
    const p = prepare({ services });
    const name = `snpa-svc-${p.key}-redis`;
    await p.start();
    const first = anonymousVolumes(name);
    await p.start(); // 前のものを消さずに起動する
    const second = anonymousVolumes(name);
    assert.deepEqual([first.map(volumeExists), second.map(volumeExists)], [[false], [true]]);
    await cleanRun(p.req.outputDir);
    assert.deepEqual([ids(p.key, "ps"), second.map(volumeExists)], [[], [false]]);
  });

  it("並行する 2 つの run で、データが混ざらない", async () => {
    const [a, b] = [prepare({ services }), prepare({ services })];
    const [sa, sb] = await Promise.all([a.start(), b.start()]);
    try {
      await Promise.all([sa.exec(redis("SET k a")), sb.exec(redis("SET k b"))]);
      assert.match((await sa.exec(redis("GET k"))).tail, /^\$1\r?\na/);
      await sa.resetServices();
      assert.match((await sa.exec(redis("GET k"))).tail, /^\$-1/);
      assert.match((await sb.exec(redis("GET k"))).tail, /^\$1\r?\nb/, "相手の作り直しでは消えない");
    } finally {
      await Promise.all([sa.remove(), sb.remove()]);
    }
  });

  it("起動の失敗は SERVICE_FAILED。サービス名と理由を付け、ほかのサービスを待たずに、コンテナを消して終わる", async () => {
    const bad = { image: "redis:7-alpine", ready: "echo まだ; false" };
    const slow = prepare({ services: { slow: bad } });
    await assert.rejects(slow.start(undefined, 2_000), (e: Error) => failsWith("SERVICE_FAILED")(e) && /slow: 2 秒以内に[^]*まだ[^]*ログの末尾:\n[^]*Ready to accept/.test(e.message));
    assert.deepEqual([ids(slow.key, "ps"), ids(slow.key, "network")], [[], []]);

    const hang = prepare({ services: { hang: { ...bad, ready: "sleep 300" } } });
    await assert.rejects(hang.start(undefined, 2_000), failsWith("SERVICE_FAILED"));

    // alpine の既定のコマンドは、すぐに終わる
    const dead = prepare({ services: { never: bad, dead: { image: IMAGE, ready: "true; sleep 1; false" } } });
    const at = Date.now();
    await assert.rejects(dead.start(), (e: Error) => failsWith("SERVICE_FAILED")(e) && /dead: ready が成功する前に止まりました（終了コード 0）/.test(e.message));
    assert.ok(Date.now() - at < 60_000);
    assert.deepEqual(ids(dead.key, "ps"), []);
  });

  it("setup でサービスを使おうとしたら、test に含めるよう案内する", async () => {
    const p = prepare({ setup: ["nslookup redis"], services });
    await assert.rejects(p.start(), (e: Error) => failsWith("SETUP_FAILED")(e) && /サービス（redis）は setup の後に起動します。.*test に含めて/.test(e.message));
  });

  it("起動を待つ間に中断しても、コンテナを残さない", async () => {
    const p = prepare({ services: { redis: { ...REDIS, ready: "false" } } });
    const ac = new AbortController();
    const done = p.start(ac.signal);
    done.catch(() => {});
    const deadline = Date.now() + 60_000;
    while (!p.logs.some((l) => l.startsWith("サービスを起動します")) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    ac.abort();
    await assert.rejects(done);
    assert.deepEqual([ids(p.key, "ps"), ids(p.key, "network")], [[], []]);
  });

  /** テストは t/ をすべて実行する。steps は、偽の Claude の 2 回目（test_impl）からの作業 */
  function scenario(test: string, steps: string[] = []) {
    const p = prepareAnalysis("", { stack: { setup: [], test, services } });
    const outs = [{ blockers: [] }, ...steps.map((_, i) => (i === 2 ? { summary: "s", findings: [], blockers: [] } : { summary: "s", blockers: [] }))];
    outs.forEach((out, i) => {
      writeFileSync(join(p.workdir, `fake-${i + 1}.out`), ok(out));
      writeFileSync(join(p.workdir, `fake-${i + 1}.sh`), `cd /work\n${steps[i - 1] ?? ""}\ncat /work/fake-${i + 1}.out\n`);
    });
    return p;
  }

  it("run 全体: Claude と前のテストのデータは CLI のテストに残らない。Claude にはサービスを伝える", async () => {
    // 前のデータが残っていれば失敗する
    const p = scenario(`${redis("SET mark 1 NX")} | grep -q OK`, [
      `touch t1; ${redis("SET mark 1")} > got-claude`,
      `touch app; ${redis("SET mark 1")} >> got-claude`,
      "",
    ]);
    await p.run(); // push 先が無いので、最後は失敗する
    const tests = p.events().split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.type === "tests_ran");
    assert.deepEqual(tests.map((e) => [e.loop, e.ok]), [[0, true], [1, true], [1, true]], JSON.stringify(p.status().error));
    assert.match(p.got("claude"), /OK|\$-1/, "Claude からもつながる");
    assert.deepEqual(JSON.parse(p.got("input-2")).services, [{ name: "redis", image: "redis:7-alpine" }]);
    assert.deepEqual(ids(p.key, "ps"), []);
  });

  it("CLI のテストの間に落ちたら、合否によらず SERVICE_FAILED にし、再試行させる", async () => {
    for (const exit of ["true", "false"]) {
      const p = scenario(`${redis("SHUTDOWN NOSAVE")}; sleep 1; ${exit}`);
      assert.equal(await p.run(), 10);
      assert.equal(p.status().error!.code, "SERVICE_FAILED");
      assert.match(p.status().error!.message, /redis: テストの間に止まりました（終了コード 0）/);
      assert.equal(existsSync(join(p.workdir, "fake-n")), false, "Claude に直させない");
    }
  });

  it("Claude の作業中に落ちても止めず、次のテストの前に作り直す", async () => {
    const p = scenario(`${redis("PING")} | grep -q PONG`, [`touch t1; ${redis("SHUTDOWN NOSAVE")}`, "touch app", ""]);
    await p.run();
    const tests = p.events().split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.type === "tests_ran");
    assert.deepEqual(tests.map((e) => e.ok), [true, true, true], JSON.stringify(p.status().error));
  });
});
