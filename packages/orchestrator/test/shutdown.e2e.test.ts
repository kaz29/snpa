import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { RunRequest } from "@snpa/common";
import { Config } from "../src/orchestrator/config.js";
import { ProcessRunner } from "../src/orchestrator/runner.js";
import { SNPA, T, body, dirOf, settle, setup, sleep, stateOf, type Setup } from "./helpers.js";

const START = [SNPA, "start"];
const until = async (cond: () => boolean, what: string, ms = 30_000) => {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timeout: ${what}`);
    await sleep(30);
  }
};
const lifecycle = (s: Setup, n: number) => {
  const p = join(dirOf(s, n), "out", "lifecycle.log");
  return existsSync(p) ? readFileSync(p, "utf8").trim().split("\n") : [];
};
/** 新しい端末で、シェルを挟まずに動かすコマンド（`ssh -t host snpa start` などと同じ）。BSD と util-linux で引数が違う */
const inTerminal = (argv: string[]) =>
  process.platform === "linux"
    ? ["script", "-qc", `exec ${argv.map((a) => `'${a.replaceAll("'", "'\\''")}'`).join(" ")}`, "/dev/null"]
    : ["script", "-q", "/dev/null", ...argv];
const children: ChildProcess[] = [];
after(() => children.forEach((c) => c.kill("SIGKILL")));

/** FakeTracker を GitHub の REST API として見せる（snpa start を別プロセスで動かすため） */
async function serve(s: Setup) {
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const c of req) text += c;
    const url = new URL(req.url!, "http://x");
    const [, id, sub, name] = /\/issues(?:\/(\d+))?(?:\/(\w+))?(?:\/(.+))?$/.exec(url.pathname) ?? [];
    const gh = (i: { number: number; title: string; body: string; url: string; state: string; labels: string[] }) => ({ ...i, html_url: i.url });
    const send = (b: unknown) => res.setHeader("Content-Type", "application/json").end(JSON.stringify(b));
    if (!id) return send((await s.tracker.listByLabel(url.searchParams.get("labels")!)).map(gh));
    if (!sub) return send(gh(await s.tracker.getIssue(id)));
    if (sub === "events") return send([]);
    if (sub === "comments") return send({ id: 1, body: "", user: null, html_url: "http://x" });
    await s.tracker.setLabels(id, req.method === "DELETE" ? { remove: [decodeURIComponent(name!)] } : { add: JSON.parse(text).labels });
    send([]);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  after(() => server.close());
  const configPath = join(s.root, "config.json");
  const { repo, ...rest } = s.config;
  writeFileSync(configPath, JSON.stringify({
    ...rest, repo: { ...repo, apiBase: `http://127.0.0.1:${(server.address() as AddressInfo).port}` },
    proposer: { command: ["true"] }, pollIntervalMs: 100, sandbox: { ...s.config.sandbox, killGraceMs: 8_000 },
  }));
  return (command: (argv: string[]) => string[] = (argv) => argv) => {
    const [cmd, ...args] = command([process.execPath, ...START, configPath]);
    const child = spawn(cmd!, args, { env: { ...process.env, GITHUB_TOKEN: "dummy-token" }, stdio: ["ignore", "pipe", "inherit"] });
    children.push(child);
    child.stdout!.resume();
    return { child, exited: new Promise<number | null>((r) => child.on("close", (code) => r(code))) };
  };
}

describe("オーケストレーターの終了と再起動", { concurrency: true }, () => {
  it("shutdown は後始末の終わりを待ち、以後は起動しない", T, async () => {
    const s = setup({ sandbox: { killGraceMs: 8_000 } });
    s.tracker.add({ number: 1, title: "[slow_stop]", body, labels: ["ai:ready"] });
    await s.orch.tick();
    await until(() => lifecycle(s, 1).length === 1, "start");
    s.tracker.add({ number: 2, title: "[ok]", body, labels: ["ai:ready"] });
    await s.orch.shutdown();
    assert.deepEqual(lifecycle(s, 1), ["start 1", "end 1"]);
    await s.orch.tick();
    assert.deepEqual(s.tracker.labelsOf("2"), ["ai:ready"]);
    assert.equal(stateOf(s, 1).status, "running", "次の起動で再開する");
  });

  it("ラベルの更新を待つ間に shutdown されたら、その run を起動しない", T, async () => {
    const s = setup();
    s.tracker.add({ number: 1, title: "[ok]", body, labels: ["ai:ready"] });
    const original = s.tracker.setLabels.bind(s.tracker);
    let release = () => {};
    const reached = new Promise<void>((arrived) => {
      s.tracker.setLabels = async (id, change) => {
        s.tracker.setLabels = original; // 止めるのは最初の 1 回だけ
        arrived();
        await new Promise<void>((r) => (release = r)); // GitHub の応答が遅い想定
        await original(id, change);
      };
    });
    const ticking = s.orch.tick();
    await reached;
    await s.orch.shutdown(); // この時点で動いている sandbox は無い
    release();
    await ticking;
    assert.equal(s.orch.runningCount, 0);
    assert.equal(existsSync(join(dirOf(s, 1), "out", "request.json")), false, "sandbox を起動していない");
    assert.equal(stateOf(s, 1).status, "running");
    assert.deepEqual(s.tracker.labelsOf("1"), ["ai:running"]);

    const orch2 = s.make(); // 次の起動で再開する
    orch2.recover();
    await settle(orch2);
    assert.deepEqual(s.tracker.labelsOf("1"), ["ai:review"]);
  });

  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP", "SIGKILL"] as const) {
    it(`snpa start を ${sig} で止めてすぐ再起動しても、sandbox は同時に 2 つ動かない`, T, async () => {
      const s = setup();
      s.tracker.add({ number: 1, title: "[slow_stop]", body, labels: ["ai:ready"] });
      const start = await serve(s);
      const first = start();
      await until(() => lifecycle(s, 1).length === 1, "start");
      first.child.kill(sig);
      const code = await first.exited;
      if (sig !== "SIGKILL") {
        assert.equal(code, 0);
        assert.deepEqual(lifecycle(s, 1), ["start 1", "end 1"], "sandbox の後に終わる");
      }
      const second = start();
      await until(() => s.tracker.labelsOf("1").includes("ai:review"), "review");
      assert.deepEqual(lifecycle(s, 1), ["start 1", "end 1", "start 2"]);
      second.child.kill("SIGTERM");
      assert.equal(await second.exited, 0);
    });
  }

  it("端末が閉じて出力先が無くなっても、SIGHUP で sandbox の後始末を待ってから 0 で終わる", T, async () => {
    const s = setup();
    s.tracker.add({ number: 1, title: "[slow_stop]", body, labels: ["ai:ready"] });
    const first = (await serve(s))();
    await until(() => lifecycle(s, 1).length === 1, "start");
    first.child.stdout!.destroy(); // 閉じた端末には書けない
    first.child.kill("SIGHUP");
    first.child.kill("SIGHUP"); // 2 回届いても、後始末は打ち切らない
    assert.equal(await first.exited, 0);
    assert.deepEqual(lifecycle(s, 1), ["start 1", "end 1"]);
  });

  it("SIGHUP が何回届いても、出力の error のリスナーは 1 回だけ足す", T, async () => {
    const s = setup();
    s.tracker.add({ number: 1, title: "[slow_stop]", body, labels: ["ai:ready"] });
    const log = join(s.root, "listeners");
    const counter = join(s.root, "count-listeners.mjs");
    // SIGHUP が届くたびに、ほかの受け取り手がすべて動いた後の、リスナーの数を書き足す
    writeFileSync(counter, `import { appendFileSync } from "node:fs";
process.on("SIGHUP", () => setImmediate(() => appendFileSync(${JSON.stringify(log)}, [process.stdout, process.stderr].map((o) => o.listenerCount("error")).join(",") + "\\n")));
`);
    const first = (await serve(s))((argv) => [argv[0]!, "--import", counter, ...argv.slice(1)]);
    await until(() => lifecycle(s, 1).length === 1, "start");
    const lines = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
    // sandbox の後始末（1.5 秒）の間に送り終える
    for (let n = 1; n <= 5; n++) {
      first.child.kill("SIGHUP");
      await until(() => lines().length === n, `SIGHUP の ${n} 回目`);
    }
    assert.equal(await first.exited, 0);
    assert.deepEqual(lines(), Array(5).fill(lines()[0]));
  });

  it("snpa start を直接動かしている端末を閉じても、固まらずに、後始末をしてから終わる", T, async () => {
    const s = setup();
    s.tracker.add({ number: 1, title: "[slow_stop]", body, labels: ["ai:ready"] });
    const terminal = (await serve(s))(inTerminal);
    await until(() => lifecycle(s, 1).length === 1, "start");
    const locks = () => readdirSync(s.config.runsRoot).filter((f) => f.startsWith(".snpa-start-"));
    assert.equal(locks().length, 1);
    const { pid } = JSON.parse(readFileSync(join(s.config.runsRoot, locks()[0]!), "utf8")) as { pid: number };
    terminal.child.kill("SIGKILL"); // 端末が閉じ、snpa に SIGHUP が届く
    try {
      // SIGHUP でそのまま落ちたときも、固まったときも、占有のファイルが残る
      await until(() => locks().length === 0, "runsRoot の占有の解除", 15_000);
    } catch (e) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // 終了している
      }
      throw e;
    }
  });

  it("sandbox は、リポジトリの中ではなく、出力先で起動する", T, async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "launch-")));
    const workdir = join(root, "work");
    const outputDir = join(root, "out");
    mkdirSync(workdir);
    const runner = new ProcessRunner({
      cli: [process.execPath, "-e", "console.log(process.cwd())", "--"], git: { userName: "o", userEmail: "o@o" }, stallTimeoutMs: 30_000, killGraceMs: 300, monitorIntervalMs: 1000,
    });
    const req = RunRequest.parse({
      schemaVersion: 1, runId: "issue-1", issue: { id: "1", title: "t" }, specPath: "spec.md", stack: "node", maxLoops: 1,
      outputDir, workdir, git: { branch: "ai/issue-1", baseSha: "0".repeat(40) },
    });
    assert.equal((await runner.start(req).done).exitCode, 0);
    assert.equal(readFileSync(join(outputDir, "cli.log"), "utf8").trim(), outputDir);
  });

  it("片付けも、出力先で起動する。出力先が消されていても失敗しない", T, async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "launch-clean-")));
    const seen = join(root, "cwd.txt");
    const outputDir = join(root, "out");
    const runner = new ProcessRunner({
      cli: [process.execPath, "-e", `require("node:fs").writeFileSync(${JSON.stringify(seen)}, process.cwd())`, "--"], git: { userName: "o", userEmail: "o@o" }, stallTimeoutMs: 30_000, killGraceMs: 300, monitorIntervalMs: 1000,
    });
    await runner.clean(outputDir);
    assert.equal(readFileSync(seen, "utf8"), outputDir);
  });

  it("残った sandbox が SIGTERM で止まらなければ SIGKILL し、無関係なプロセスには触れない", T, async () => {
    const out = join(mkdtempSync(join(tmpdir(), "orphan-")), "out");
    mkdirSync(out);
    const runner = new ProcessRunner({ cli: ["x"], git: { userName: "o", userEmail: "o@o" }, stallTimeoutMs: 1, killGraceMs: 300, monitorIntervalMs: 1 });
    assert.equal(runner.stopOrphan(out), false, "記録が無い");

    /** SIGTERM では終わらず、標準入力をそのまま返すプロセス */
    const hold = async (...args: string[]) => {
      const c = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{});process.stdin.pipe(process.stdout);setInterval(()=>{},1000);console.log(1)", ...args], { stdio: ["pipe", "pipe", "ignore"] });
      children.push(c);
      c.stdin!.on("error", () => {}); // 終わった後に書いた場合
      const exited = new Promise<NodeJS.Signals | null>((r) => c.on("exit", (_, signal) => r(signal)));
      await new Promise((r) => c.stdout!.once("data", r));
      /** 呼んだ後に書いたものが返るか。SIGKILL を送られていれば、片付く前でも返せない */
      const answers = () => {
        const reply = new Promise<boolean>((r) => c.stdout!.once("data", () => r(true)));
        c.stdin!.write("ping\n");
        return Promise.race([reply, exited.then(() => false)]);
      };
      return { pid: c.pid!, exited, answers };
    };
    /** 猶予の前と後は、実時間を待たずに、時計を差し替えて作る。f は同期なので、ほかのテストには影響しない */
    const at = <V>(time: number, f: () => V): V => {
      const real = Date.now;
      Date.now = () => time;
      try {
        return f();
      } finally {
        Date.now = real;
      }
    };

    const orphan = await hold(join(out, "request.json"));
    writeFileSync(join(out, "sandbox.pid"), String(orphan.pid));
    const t0 = Date.now();
    assert.equal(at(t0, () => runner.stopOrphan(out)), true);
    assert.equal(at(t0 + 299, () => runner.stopOrphan(out)), true);
    assert.equal(await orphan.answers(), true, "猶予の間は SIGKILL しない");
    assert.equal(at(t0 + 300, () => runner.stopOrphan(out)), true);
    assert.equal(await Promise.race([orphan.exited, sleep(10_000).then(() => "まだ動いている")]), "SIGKILL");
    assert.equal(runner.stopOrphan(out), false);
    assert.equal(existsSync(join(out, "sandbox.pid")), false);

    const other = await hold("unrelated"); // PID が使い回された想定
    writeFileSync(join(out, "sandbox.pid"), String(other.pid));
    assert.equal(runner.stopOrphan(out), false);
    assert.equal(await other.answers(), true);
  });

  it("残った sandbox の有無を確かめられない間は起動しない", T, async () => {
    const s = setup();
    s.tracker.add({ number: 3, title: "[ok]", body, labels: ["ai:ready"] });
    mkdirSync(dirOf(s, 3), { recursive: true });
    const original = s.runner.stopOrphan.bind(s.runner);
    s.runner.stopOrphan = () => { throw new Error("ps がない"); };
    s.orch.recover();
    await s.orch.tick();
    assert.deepEqual(s.tracker.labelsOf("3"), ["ai:ready"]);
    s.runner.stopOrphan = original;
    await settle(s.orch);
    assert.deepEqual(s.tracker.labelsOf("3"), ["ai:review"]);
  });
});

describe("設定", () => {
  const base = { repo: { owner: "o", name: "r", cloneUrl: "x" }, runsRoot: "./runs", sandbox: { cli: ["cli"] } };
  it("相対パスの runsRoot を絶対パスに直す（sandbox は別の場所で動くため）", () => {
    assert.equal(Config.parse(base).runsRoot, resolve("runs"));
  });
  it("廃止した sandbox.command と cleanCommand が残っていれば、書き換え方を示してエラーにする", () => {
    for (const key of ["command", "cleanCommand"]) {
      const { issues } = Config.safeParse({ ...base, sandbox: { cli: ["cli"], [key]: ["cli", "x"] } }).error!;
      assert.match(issues.map((i) => i.message).join(), new RegExp(`sandbox\\.${key} は廃止しました。sandbox\\.cli に`));
    }
  });
});
