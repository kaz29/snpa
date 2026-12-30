import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { readStatus } from "@snpa/common";
import { T, attemptsOf, body, dirOf, reply, sleep, stateOf, type Setup } from "./helpers.js";
import { fakeGitHub, project, projectsRoot, snpaStart } from "./projects-helpers.js";

/* 2 つのプロジェクトを `snpa start --all` で動かす（docs/specs/issue-206.md） */

const all = (dir: string, ...more: string[]) => ["--all", "--projects-dir", dir, ...more];
const add = (s: Setup, n: number, title: string) => s.tracker.add({ number: n, title, body, labels: ["ai:ready"] });
const reviewed = (s: Setup, n: number) => s.tracker.labelsOf(String(n)).includes("ai:review");
const running = (s: Setup, n: number) => existsSync(join(dirOf(s, n), "out", "status.json")) && readStatus(join(dirOf(s, n), "out"))?.state === "running";
const launched = (s: Setup, n: number) => existsSync(join(dirOf(s, n), "out", "request.json"));
const release = (s: Setup, n: number) => writeFileSync(join(dirOf(s, n), "out", "release"), "");
const lifecycle = (s: Setup, n: number) => {
  const p = join(dirOf(s, n), "out", "lifecycle.log");
  return existsSync(p) ? readFileSync(p, "utf8").trim().split("\n") : [];
};

async function two(files: Record<string, unknown> = {}, config: Record<string, unknown> = {}) {
  const gh = await fakeGitHub();
  const dir = projectsRoot();
  const a = project(dir, gh, "order-api", { file: files, config }).s;
  const b = project(dir, gh, "user-api", { file: files, config }).s;
  return { gh, dir, a, b };
}

describe("2 つのプロジェクトをまとめて動かす", { concurrency: 3 }, () => {
  it("それぞれの issue が完了し、ログの行に project が付く。トークンは出さない", T, async () => {
    const { dir, a, b } = await two();
    add(a, 1, "[ok]");
    add(b, 1, "[ok]");
    const p = snpaStart(all(dir));
    await p.wait(() => reviewed(a, 1) && reviewed(b, 1), "両方の review");
    await p.stop();
    const runs = p.logs().filter((l) => l.message === "run started");
    assert.deepEqual(runs.map((l) => `${l.project} ${l.runId}`).sort(), ["order-api issue-1", "user-api issue-1"]);
    for (const line of p.logs()) {
      if (line.runId === undefined && line.repo === undefined) continue;
      assert.ok(line.project === "order-api" || line.project === "user-api", JSON.stringify(line));
    }
    assert.ok(!p.output().includes("dummy-token"));
    // 別のリポジトリの記録は混ざらない
    for (const [s, name] of [[a, "order-api"], [b, "user-api"]] as const) {
      const request = JSON.parse(readFileSync(join(dirOf(s, 1), "out", "request.json"), "utf8"));
      assert.equal(request.github.repo, name);
    }
  });

  it("--max-runs 1 では、同時に 1 件しか動かない。1 つのプロジェクトが枠を取り続けない", T, async () => {
    const { dir, a, b } = await two();
    const issues = [[a, 1], [a, 2], [a, 3], [b, 1]] as const;
    for (const [s, n] of issues.slice(0, 3)) add(s, n, "[gate]");
    const p = snpaStart(all(dir, "--max-runs", "1"));
    await p.wait(() => running(a, 1), "order-api の run");
    add(b, 1, "[gate]");
    await sleep(700); // user-api が待ちに入る
    const done = new Set<string>();
    const order: string[] = [];
    const key = (s: Setup, n: number) => `${s.config.repo.name}/${n}`;
    for (let i = 0; i < issues.length; i++) {
      const open = () => issues.filter(([s, n]) => launched(s, n) && !done.has(key(s, n)));
      await p.wait(() => open().some(([s, n]) => running(s, n)), "次の run");
      await sleep(700); // issue の確認を何度か繰り返す
      assert.equal(open().length, 1, `同時に 1 件: ${open().map(([s, n]) => key(s, n))}`);
      const [s, n] = open()[0]!;
      order.push(s.config.repo.name);
      release(s, n);
      done.add(key(s, n));
    }
    await p.wait(() => issues.every(([s, n]) => reviewed(s, n)), "すべての review");
    await p.stop();
    // user-api は、order-api の残りがすべて終わるまで待たされない
    assert.ok(order.indexOf("user-api") < 3, `${order}`);
  });

  for (const [name, args, max] of [["既定は 3", [], 3], ["--max-runs 4", ["--max-runs", "4"], 4], ["--max-runs=2", ["--max-runs=2"], 2]] as const) {
    it(`合計の上限まで並行して動く（${name}）`, T, async () => {
      const { dir, a, b } = await two({ concurrency: 3 });
      const issues = [a, b].flatMap((s) => [1, 2, 3].map((n) => [s, n] as const));
      for (const [s, n] of issues) add(s, n, "[gate]");
      const p = snpaStart(all(dir, ...args));
      const count = () => issues.filter(([s, n]) => launched(s, n)).length;
      await p.wait(() => count() >= max, `${max} 件`);
      await sleep(1_500);
      assert.equal(count(), max);
      await p.stop();
    });
  }

  it("各設定の concurrency も効く", T, async () => {
    const { dir, a, b } = await two({ concurrency: 1 });
    const issues = [a, b].flatMap((s) => [1, 2].map((n) => [s, n] as const));
    for (const [s, n] of issues) add(s, n, "[gate]");
    const p = snpaStart(all(dir, "--max-runs", "4"));
    await p.wait(() => issues.filter(([s, n]) => launched(s, n)).length >= 2, "2 件");
    await sleep(1_500);
    for (const s of [a, b]) assert.equal([1, 2].filter((n) => launched(s, n)).length, 1);
    await p.stop();
  });
});

describe("1 つのプロジェクトの失敗", { concurrency: 3 }, () => {
  it("片方の GitHub が失敗していても、もう片方は続く（--max-runs 1）。直れば、失敗していたほうも動く", T, async () => {
    const { gh, dir, a, b } = await two();
    let broken = true;
    gh.respond = (repo) => (broken && repo === "order-api" ? { status: 500 } : null);
    add(a, 1, "[ok]");
    add(b, 1, "[ok]");
    add(b, 2, "[ok]");
    const p = snpaStart(all(dir, "--max-runs", "1"));
    await p.wait(() => reviewed(b, 1) && reviewed(b, 2), "user-api の review");
    assert.equal(launched(a, 1), false);
    const failed = p.logs().filter((l) => l.level === "error");
    assert.ok(failed.length > 0 && failed.every((l) => l.project === "order-api"), p.output().slice(-2_000));
    broken = false;
    await p.wait(() => reviewed(a, 1), "order-api の review");
    await p.stop();
  });

  it("待っていたプロジェクトの GitHub が失敗し始めても、枠を持ったままにしない", T, async () => {
    const { gh, dir, a, b } = await two();
    add(a, 1, "[gate]");
    const p = snpaStart(all(dir, "--max-runs", "1"));
    await p.wait(() => running(a, 1), "order-api の run");
    add(b, 1, "[ok]");
    await sleep(700); // user-api が待ちに入る
    add(a, 2, "[ok]");
    gh.respond = (repo) => (repo === "user-api" ? { status: 500 } : null);
    await sleep(500);
    release(a, 1);
    await p.wait(() => reviewed(a, 2), "order-api の次の run");
    await p.stop();
  });

  it("片方の clone が遅くても、もう片方は進む", T, async () => {
    // 応答しない git のサーバー
    const silent = createServer(() => {});
    let asked = 0;
    silent.on("request", () => asked++);
    await new Promise<void>((r) => silent.listen(0, "127.0.0.1", r));
    after(() => {
      silent.closeAllConnections();
      silent.close();
    });
    const gh = await fakeGitHub();
    const dir = projectsRoot();
    const a = project(dir, gh, "order-api", { repo: { cloneUrl: `http://127.0.0.1:${(silent.address() as AddressInfo).port}/r.git` } }).s;
    const b = project(dir, gh, "user-api").s;
    add(a, 1, "[ok]");
    const p = snpaStart(all(dir));
    await p.wait(() => asked > 0, "clone の開始");
    add(b, 1, "[ok]");
    add(b, 2, "[ok]");
    await p.wait(() => reviewed(b, 1) && reviewed(b, 2), "user-api の review");
    assert.equal(launched(a, 1), false);
    await p.stop();
    silent.closeAllConnections();
  });

  it("片方にラベルの権限が無ければ、そのプロジェクトだけを止めて、ほかは続け、最後に 1 で終わる", T, async () => {
    const { gh, dir, a, b } = await two();
    a.tracker.denyLabels();
    add(a, 1, "[ok]");
    add(b, 1, "[ok]");
    const p = snpaStart(all(dir, "--max-runs", "1"));
    await p.wait(() => reviewed(b, 1) && p.output().includes("Read and write"), "user-api の review");
    const stopped = gh.count("order-api");
    add(b, 2, "[ok]");
    await p.wait(() => reviewed(b, 2), "user-api の次の review");
    assert.equal(gh.count("order-api"), stopped, "止めたプロジェクトの確認は続けない");
    assert.equal(launched(a, 1), false);
    const line = p.logs().find((l) => JSON.stringify(l).includes("Read and write"))!;
    assert.equal(line.project, "order-api");
    p.child.kill("SIGINT");
    assert.equal(await p.exitCode(), 1, p.output());
  });

  it("止めたプロジェクトの sandbox は終わらせ、ほかのプロジェクトの sandbox は動かし続ける", T, async () => {
    const { dir, a, b } = await two({ concurrency: 2 });
    add(a, 1, "[slow_stop]");
    add(b, 1, "[gate]");
    const p = snpaStart(all(dir));
    await p.wait(() => lifecycle(a, 1).length === 1 && running(b, 1), "両方の run");
    a.tracker.denyLabels();
    add(a, 2, "[ok]");
    await p.wait(() => lifecycle(a, 1).length === 2, "order-api の sandbox の終了");
    assert.ok(running(b, 1));
    release(b, 1);
    await p.wait(() => reviewed(b, 1), "user-api の review");
    assert.equal(stateOf(a, 1).status, "running", "次の起動で再開する");
    p.child.kill("SIGTERM");
    assert.equal(await p.exitCode(), 1, p.output());
  });

  it("全部のプロジェクトが止まったら、1 で終わる", T, async () => {
    const { dir, a, b } = await two();
    for (const s of [a, b]) {
      s.tracker.denyLabels();
      add(s, 1, "[ok]");
    }
    const p = snpaStart(all(dir));
    assert.equal(await p.exitCode(), 1, p.output());
    assert.equal(p.output().split("Read and write").length - 1, 2, p.output());
  });

  it("rate limit の待ちは、同じ apiBase のプロジェクトで共有し、apiBase が違うものは分ける", T, async () => {
    const gh = await fakeGitHub();
    const other = await fakeGitHub();
    const dir = projectsRoot();
    project(dir, gh, "order-api");
    project(dir, gh, "user-api");
    project(dir, other, "ghes-api");
    let limited = false;
    const p = snpaStart(all(dir));
    await p.wait(() => gh.count("order-api") > 1 && gh.count("user-api") > 1 && other.count("ghes-api") > 1, "確認の開始");
    gh.respond = (repo) => {
      if (limited || repo !== "order-api") return null;
      limited = true;
      return { status: 429, headers: { "retry-after": "60" } };
    };
    await p.wait(() => limited, "429");
    await sleep(700); // 送り済みの要求を待つ
    const [shared, separate] = [gh.requests.length, other.count("ghes-api")];
    await sleep(1_500);
    assert.equal(gh.requests.length, shared, "同じ apiBase には、どのプロジェクトからも送らない");
    assert.ok(other.count("ghes-api") > separate + 3, "別の apiBase は続ける");
    await p.stop();
  });
});

describe("終了と再起動", () => {
  it("SIGTERM で全プロジェクトの sandbox が終わり、再起動で続きから動く", T, async () => {
    const { dir, a, b } = await two();
    add(a, 1, "[slow_stop]");
    add(b, 1, "[slow_stop]");
    const first = snpaStart(all(dir));
    await first.wait(() => lifecycle(a, 1).length === 1 && lifecycle(b, 1).length === 1, "両方の start");
    await first.stop();
    for (const s of [a, b]) {
      assert.deepEqual(lifecycle(s, 1), ["start 1", "end 1"], "sandbox の後に終わる");
      assert.equal(stateOf(s, 1).status, "running");
    }
    const second = snpaStart(all(dir));
    await second.wait(() => reviewed(a, 1) && reviewed(b, 1), "両方の review");
    for (const s of [a, b]) {
      assert.deepEqual(lifecycle(s, 1), ["start 1", "end 1", "start 2"]);
      assert.equal(attemptsOf(s, 1), 2);
    }
    await second.stop();
  });
});

describe("herdr への状態の報告", () => {
  it("全プロジェクトを合わせた 1 つの状態を、<プロジェクト>/<run> の形で伝える", T, async () => {
    const { dir, a, b } = await two();
    const log = join(dirname(dir), "herdr.jsonl");
    const bin = join(dirname(dir), "herdr");
    writeFileSync(bin, `#!${process.execPath}\nrequire("node:fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + "\\n");\n`);
    chmodSync(bin, 0o755);
    /** 「状態 メッセージ」か release */
    const views = () =>
      (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : []).map((l) => {
        const args = JSON.parse(l) as string[];
        if (args[1] === "release-agent") return "release";
        const flag = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
        return [flag("--state"), flag("--message")].filter(Boolean).join(" ");
      });
    const p = snpaStart(all(dir), { env: { HERDR_ENV: "1", HERDR_BIN_PATH: bin, HERDR_PANE_ID: "w1:p1" } });
    const shows = (expected: string) => p.wait(() => views().at(-1) === expected, `「${expected}」（今まで: ${JSON.stringify(views())}）`);

    await shows("idle");
    add(a, 12, "[gate]");
    await shows("working 実行中 1 件: order-api/issue-12");
    add(b, 12, "[gate]");
    await shows("working 実行中 2 件: order-api/issue-12, user-api/issue-12");
    add(b, 3, "[blocked]");
    await shows("blocked 回答待ち 1 件: user-api/issue-3");
    add(a, 4, "[blocked]");
    await shows("blocked 回答待ち 2 件: order-api/issue-4, user-api/issue-3");
    release(a, 12);
    release(b, 12);
    await p.wait(() => reviewed(a, 12) && reviewed(b, 12), "review");
    reply(a, 4);
    reply(b, 3);
    await shows("idle");
    await p.stop();
    assert.equal(views().at(-1), "release");
    assert.equal(views().filter((v) => v === "release").length, 1);
  });
});
