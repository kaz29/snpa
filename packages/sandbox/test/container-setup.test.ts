import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, it, mock } from "node:test";
import { readStatus, writeStatusAtomic } from "@snpa/common";
import { cleanRun, RunActiveError } from "../src/clean.js";
import { main } from "../src/cli.js";
import { cacheVolume, type Sandbox } from "../src/container.js";
import { executeRun } from "../src/run.js";
import { inspectClone } from "../src/workspace.js";
import { cleanUp, commitAll, failsWith, ids, noDocker, ok, prepare, prepareAnalysis, sh } from "./container-helpers.js";

describe("Sandbox（実際の Docker）", { skip: noDocker }, () => {
  after(cleanUp);

  it("setup はロックファイルが変わったときと volume が消えたときだけやり直す。残ったコンテナは次の起動で消す", async () => {
    const p = prepare();
    const setups = async (s: Sandbox) => (await s.exec("wc -l < /cache/setups")).tail.trim();
    const first = await p.start();
    await first.exec("touch node_modules/kept");
    const second = await p.start(); // first を消さずに起動する
    assert.equal(ids(p.key, "ps").length, 3, "作業用、中継用、出口");
    assert.equal(await setups(second), "1");
    assert.equal((await second.exec("test -e node_modules/kept")).code, 0, "依存を引き継ぐ");
    writeFileSync(join(p.workdir, "lock"), "2");
    const third = await p.start();
    assert.equal(await setups(third), "2");
    await third.remove();
    const deps = ids(p.key, "volume").filter((v) => v.startsWith("snpa-deps-"));
    assert.equal(deps.length, 1);
    sh("docker", ["volume", "rm", ...deps]);
    const fourth = await p.start();
    assert.equal(await setups(fourth), "3");
    await fourth.remove();
  });

  for (const [how, removeVolumes] of [
    [" clean で", async (p: ReturnType<typeof prepare>) => void (await cleanRun(p.req.outputDir))],
    ["手で", async (p: ReturnType<typeof prepare>) => void sh("docker", ["volume", "rm", ...ids(p.key, "volume")])],
  ] as const) {
    it(`専用 volume を${how}消し、作り直した直後に失敗しても、次の起動で setup を省かない`, async () => {
      const p = prepare({ setup: ["echo run >> /cache/setups", "touch node_modules/installed"] });
      await (await p.start()).remove();
      await removeVolumes(p);
      // 同名のネットワークを先に作り、volume を作った後、setup の前で失敗させる
      const network = `snpa-net-${p.key}`;
      sh("docker", ["network", "create", network]);
      try {
        await assert.rejects(p.start(), /ネットワークの作成/);
      } finally {
        sh("docker", ["network", "rm", network]);
      }
      assert.equal(ids(p.key, "volume").length, 2, "volume は作り直されている");
      const s = await p.start();
      assert.equal((await s.exec("test -e node_modules/installed")).code, 0, "依存が入っている");
      assert.equal((await s.exec("wc -l < /cache/setups")).tail.trim(), "2");
      await s.remove();
    });
  }

  it("setup が失敗したらコンテナを消し、次回やり直す", async () => {
    const p = prepare({ setup: ["echo boom; exit 3"] });
    for (let i = 0; i < 2; i++) {
      await assert.rejects(p.start(), (e: Error) => failsWith("SETUP_FAILED")(e) && /boom/.test(e.message));
      assert.deepEqual(ids(p.key, "ps"), []);
    }
  });

  it("clean: コンテナと専用 volume だけを消し、他の run と共通キャッシュは残す。実行中なら消さない", async () => {
    const p = prepare();
    const other = prepare();
    await Promise.all([p.start(), other.start().then((s) => s.remove())]); // p のコンテナは残っている
    await executeRun(p.req, { flow: async () => ({ state: "succeeded" }) });
    const done = readStatus(p.req.outputDir)!;
    writeStatusAtomic(p.req.outputDir, { ...done, state: "running", heartbeatAt: new Date().toISOString() });
    await assert.rejects(cleanRun(p.req.outputDir), RunActiveError);
    assert.equal(ids(p.key, "volume").length, 2);

    writeStatusAtomic(p.req.outputDir, { ...done, state: "running", heartbeatAt: new Date(Date.now() - 10 * 60_000).toISOString() });
    assert.equal(await cleanRun(p.req.outputDir), 2, "依存と HOME");
    assert.deepEqual([ids(p.key, "ps"), ids(p.key, "network"), ids(p.key, "volume")], [[], [], []]);
    assert.equal(ids(other.key, "volume").length, 2);
    sh("docker", ["volume", "inspect", cacheVolume(inspectClone(p.workdir), "s")]);
    assert.equal(await cleanRun(p.req.outputDir), 0, "何も無くても失敗しない");

    const cli = async () => {
      let output = "";
      const log = mock.method(console, "log", (s: string) => void (output += `${s}\n`));
      try {
        assert.equal(await main(["clean", "--output-dir", p.req.outputDir]), 0);
      } finally {
        log.mock.restore();
      }
      return output;
    };
    assert.ok((await cli()).includes(`rm -rf ${p.root}\n`), "人用の run では、残したファイルの消し方を示す");
    writeFileSync(join(p.root, "state.json"), "{}");
    assert.doesNotMatch(await cli(), /rm -rf/, "オーケストレーターの run では示さない");
  });

  it("run 全体: 起動時の setup が上限までに終わらなければ、再試行できる失敗にして、コンテナを消す", async () => {
    const p = prepareAnalysis(ok([]), { commandTimeoutMs: 1_500, stack: { setup: ["echo begin; sleep 300"] } });
    const at = Date.now();
    assert.equal(await p.run(), 10);
    assert.ok(Date.now() - at < 60_000);
    const { code, message } = p.status().error!;
    assert.equal(code, "SETUP_FAILED");
    assert.match(message, /1\.5 秒以内に終わりませんでした: echo begin; sleep 300\nbegin/);
    assert.deepEqual(ids(p.key, "ps"), []);
    assert.equal(existsSync(join(p.req.outputDir, "setup-hash")), false, "次回やり直す");
  });

  it("認証情報か指示書が無ければ、コンテナを用意せずに終わる", async () => {
    const p = prepare();
    assert.equal(await executeRun(p.req, { flow: p.flow }), 30);
    assert.equal(readStatus(p.req.outputDir)!.error!.code, "SPEC_INVALID");
    const token = process.env.CLAUDE_CODE_OAUTH_TOKEN;
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    try {
      assert.equal(await executeRun(p.req, { flow: p.flow }), 30);
    } finally {
      process.env.CLAUDE_CODE_OAUTH_TOKEN = token;
    }
    assert.equal(readStatus(p.req.outputDir)!.error!.code, "AUTH_MISSING");
    assert.equal(await executeRun({ ...p.req, github: undefined }, { flow: p.flow }), 30);
    assert.equal(readStatus(p.req.outputDir)!.error!.code, "GITHUB_NOT_CONFIGURED");
    assert.deepEqual(ids(p.key, "volume"), []);
  });

  it("run 全体: setup の途中で中断すると、コンテナを消して 130 で終わる", async () => {
    const p = prepare({ setup: ["touch started; sleep 300"] });
    writeFileSync(join(p.workdir, "spec.md"), "仕様");
    commitAll(p.workdir);
    const ac = new AbortController();
    const done = executeRun(p.req, { flow: p.flow, signal: ac.signal });
    const deadline = Date.now() + 60_000;
    while (!existsSync(join(p.workdir, "started")) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    const at = Date.now();
    ac.abort();
    assert.equal(await done, 130);
    assert.ok(Date.now() - at < 8_000);
    assert.deepEqual(ids(p.key, "ps"), []);
  });

  it("実プロセス: setup の途中で端末を閉じる（SIGHUP）と、コンテナを消して 130 で終わる", { timeout: 120_000 }, async () => {
    const p = prepare({ setup: ["touch started; sleep 300"] });
    writeFileSync(join(p.workdir, "spec.md"), "仕様");
    commitAll(p.workdir);
    const requestPath = join(p.root, "request.json");
    writeFileSync(requestPath, JSON.stringify(p.req));
    const cli = fileURLToPath(new URL("container-cli.ts", import.meta.url));
    const child = spawn(process.execPath, ["--import", "tsx", cli, "run", "--request", requestPath, "--stacks-dir", join(p.root, "stacks")], {
      cwd: fileURLToPath(new URL(".", import.meta.url)), detached: true, stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (d) => (output += d));
    const closed = new Promise<number | null>((done) => child.on("close", done));
    try {
      const deadline = Date.now() + 60_000;
      while (!existsSync(join(p.workdir, "started")) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
      assert.ok(existsSync(join(p.workdir, "started")), output);
      // 端末とシェルの両方から届くことがある。後始末の docker を動かしている間にも届くよう、終わるまで送り続ける
      const hangup = () => {
        try {
          process.kill(-child.pid!, "SIGHUP"); // docker のコマンドを含む全体に届く
        } catch {
          // 終了している
        }
      };
      hangup();
      const again = setInterval(hangup, 20);
      void closed.then(() => clearInterval(again));
      assert.equal(await closed, 130, output);
      assert.equal(readStatus(p.req.outputDir)!.state, "cancelled");
      assert.deepEqual(ids(p.key, "ps"), []);
    } finally {
      child.kill("SIGKILL");
    }
  });
});
