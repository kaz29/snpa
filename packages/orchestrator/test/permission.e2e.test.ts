import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { readStatus } from "@snpa/common";
import { TrackerPermissionError } from "../src/orchestrator/ports.js";
import { T, attemptsOf, body, dirOf, receiptOf, reply, requestOf, settle, setup, sleep, stateOf, type Setup } from "./helpers.js";

/* トークンに issue の書き込み権限が無いときの `snpa start`（docs/specs/151-no-write-permission.md） */

/** 起動するもの。SNPA_CLI に snpa の入口の絶対パスを指定すると、`snpa start` で動かす */
const START = process.env.SNPA_CLI ? [process.env.SNPA_CLI, "start"] : ["--import", "tsx", resolve(dirname(fileURLToPath(import.meta.url)), "../src/main.ts")];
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
const started = (s: Setup, n: number) => existsSync(join(dirOf(s, n), "out", "request.json"));
const children: ChildProcess[] = [];
after(() => children.forEach((c) => c.kill("SIGKILL")));

/**
 * FakeTracker を GitHub の REST API として見せる（main.ts を別プロセスで動かすため）。
 * 権限の不足は 403、それ以外の失敗は 500 で返す。respond で、ラベルの変更への応答を差し替えられる。
 */
async function serve(s: Setup) {
  const fake: { respond: (() => { status: number; headers?: Record<string, string>; text: string } | null) | null } = { respond: null };
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const c of req) text += c;
    const url = new URL(req.url!, "http://x");
    const [, id, sub, name] = /\/issues(?:\/(\d+))?(?:\/(\w+))?(?:\/(.+))?$/.exec(url.pathname) ?? [];
    const gh = (i: { number: number; title: string; body: string; url: string; state: string; labels: string[] }) => ({ ...i, html_url: i.url });
    const send = (b: unknown) => res.setHeader("Content-Type", "application/json").end(JSON.stringify(b));
    try {
      if (!id) return send((await s.tracker.listByLabel(url.searchParams.get("labels")!)).map(gh));
      if (!sub) return send(gh(await s.tracker.getIssue(id)));
      if (sub === "events") {
        const { labels } = await s.tracker.getIssue(id);
        const events = await Promise.all(labels.map(async (l) => ({ event: "labeled", label: { name: l }, created_at: await s.tracker.labeledAt(id, l) })));
        return send(events);
      }
      if (sub === "comments") {
        await s.tracker.addComment(id, JSON.parse(text).body);
        return send({ id: 1, body: "", user: null, html_url: "http://x" });
      }
      const other = fake.respond?.();
      if (other) return res.writeHead(other.status, other.headers).end(other.text);
      await s.tracker.setLabels(id, req.method === "DELETE" ? { remove: [decodeURIComponent(name!)] } : { add: JSON.parse(text).labels });
      send([]);
    } catch (e) {
      res.writeHead(e instanceof TrackerPermissionError ? 403 : 500).end(JSON.stringify({ message: (e as Error).message }));
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  after(() => {
    server.closeAllConnections();
    server.close();
  });
  // この後にテストの中で作る run の request.json にも、同じ apiBase が残るようにする
  s.config.repo.apiBase = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const configPath = join(s.root, "config.json");
  const { repo, ...rest } = s.config;
  writeFileSync(configPath, JSON.stringify({
    ...rest, repo,
    proposer: { command: ["true"] }, pollIntervalMs: 100, sandbox: { ...s.config.sandbox, killGraceMs: 8_000 },
  }));
  const start = () => {
    const child = spawn(process.execPath, [...START, configPath], { env: { ...process.env, GITHUB_TOKEN: "dummy-token" }, stdio: ["ignore", "pipe", "pipe"] });
    children.push(child);
    let output = "";
    child.stdout!.on("data", (b) => (output += b));
    child.stderr!.on("data", (b) => (output += b));
    let code: number | null | undefined;
    child.on("close", (c) => (code = c));
    return {
      child,
      output: () => output,
      running: () => code === undefined,
      /** 自分で終わるのを待つ */
      exitCode: async () => {
        await until(() => code !== undefined, `snpa start が終わらない:\n${output.slice(-2_000)}`, 30_000).catch((e) => {
          child.kill("SIGKILL");
          throw e;
        });
        return code;
      },
      /** Ctrl+C で止める */
      stop: async () => {
        child.kill("SIGINT");
        await until(() => code !== undefined, "SIGINT で終わらない");
        assert.equal(code, 0);
      },
    };
  };
  return { start, fake };
}

/** 権限の不足を知らせるログが 1 回だけ出て、直し方が分かる */
function assertExplained(output: string) {
  assert.equal(output.split("Read and write").length - 1, 1, `エラーのログは 1 回:\n${output}`);
  const line = output.split("\n").find((l) => l.includes("Read and write"))!;
  assert.match(line, /Issues/);
  assert.match(output, /対象.*リポジトリ|リポジトリ.*対象/, "トークンの対象にリポジトリが入っているかの確認");
  assert.match(output, /snpa start.*起動し直/, "直した後の起動し直し");
  assert.ok(!output.includes("dummy-token"), "トークンを出さない");
}

/** 権限が無いまま起動して、終了コード 1 で終わることを確かめる */
async function assertRefused(start: Awaited<ReturnType<typeof serve>>["start"]) {
  const run = start();
  assert.equal(await run.exitCode(), 1);
  assertExplained(run.output());
}

describe("状態ラベルを変える権限が無い", { concurrency: 4 }, () => {
  it("着手では、sandbox を起動せずに終了コード 1 で終わる。起動し直しても同じで、権限を直せば着手する", T, async () => {
    const s = setup({ concurrency: 2 });
    s.tracker.add({ number: 1, title: "[ok]", body, labels: ["ai:ready"] });
    s.tracker.add({ number: 2, title: "[ok]", body, labels: ["ai:ready"] });
    s.tracker.denyLabels();
    const { start } = await serve(s);
    for (let i = 0; i < 2; i++) {
      await assertRefused(start);
      assert.deepEqual([started(s, 1), started(s, 2)], [false, false], "sandbox を起動していない");
      assert.deepEqual([s.tracker.labelsOf("1"), s.tracker.labelsOf("2")], [["ai:ready"], ["ai:ready"]]);
    }

    s.tracker.allowLabels();
    const run = start();
    await until(() => ["1", "2"].every((id) => s.tracker.labelsOf(id).join() === "ai:review"), "review");
    assert.deepEqual([attemptsOf(s, 1), attemptsOf(s, 2)], [1, 1]);
    await run.stop();
  });

  it("動いているほかの run は、後始末の終わりを待ってから終わる。起動し直すと続きから動く", T, async () => {
    const s = setup({ concurrency: 2 });
    s.tracker.add({ number: 1, title: "[slow_stop]", body, labels: ["ai:ready"] });
    const { start } = await serve(s);
    const first = start();
    await until(() => lifecycle(s, 1).length === 1, "start");
    s.tracker.denyLabels();
    s.tracker.add({ number: 2, title: "[ok]", body, labels: ["ai:ready"] });
    assert.equal(await first.exitCode(), 1);
    assertExplained(first.output());
    assert.deepEqual(lifecycle(s, 1), ["start 1", "end 1"], "sandbox の後に終わる");
    assert.equal(started(s, 2), false);
    assert.equal(stateOf(s, 1).status, "running", "次の起動で再開する");

    s.tracker.allowLabels();
    const second = start();
    await until(() => ["1", "2"].every((id) => s.tracker.labelsOf(id).join() === "ai:review"), "review");
    assert.deepEqual(lifecycle(s, 1), ["start 1", "end 1", "start 2"]);
    await second.stop();
  });

  it("回答による再開では、sandbox を起動せずに終わる。受理した回答は、権限を直して起動し直すと使われる", T, async () => {
    const s = setup();
    // run の記録と同じ apiBase で起動する（違うと、別のリポジトリの runsRoot になる）
    const { start } = await serve(s);
    s.tracker.add({ number: 3, title: "[blocked]", body, labels: ["ai:ready"] });
    await settle(s.orch);
    assert.deepEqual(s.tracker.labelsOf("3"), ["ai:blocked"]);
    const replyId = reply(s, 3);
    s.tracker.denyLabels();
    for (let i = 0; i < 2; i++) {
      await assertRefused(start);
      assert.equal(attemptsOf(s, 3), 1, "sandbox を起動していない");
    }

    s.tracker.allowLabels();
    const run = start();
    await until(() => s.tracker.labelsOf("3").join() === "ai:review", "review");
    assert.equal(attemptsOf(s, 3), 2);
    assert.equal(receiptOf(s, 3, replyId)?.result, "accepted");
    assert.deepEqual(requestOf(s, 3).resolutions.map((r) => r.answer), ["最大50、既定10"]);
    await run.stop();
  });

  it("自動再試行では、sandbox を起動せずに終わる。権限を直して起動し直すと再試行する", T, async () => {
    const s = setup({ retryBackoffMs: 2_000 });
    // run の記録と同じ apiBase で起動する（違うと、別のリポジトリの runsRoot になる）
    const { start } = await serve(s);
    s.tracker.add({ number: 4, title: "[flaky]", body, labels: ["ai:ready"] });
    const deadline = Date.now() + 30_000;
    do {
      assert.ok(Date.now() < deadline, "retry_wait にならない");
      await s.orch.tick();
      await sleep(40);
    } while (stateOf(s, 4).status !== "retry_wait");
    s.tracker.denyLabels();
    for (let i = 0; i < 2; i++) {
      await assertRefused(start);
      assert.equal(attemptsOf(s, 4), 1, "sandbox を起動していない");
    }

    s.tracker.allowLabels();
    const run = start();
    await until(() => s.tracker.labelsOf("4").join() === "ai:review", "review");
    assert.equal(attemptsOf(s, 4), 2);
    await run.stop();
  });

  for (const [n, title, result, label] of [
    [5, "[ok]", "succeeded", "ai:review"],
    [6, "[blocked]", "blocked", "ai:blocked"],
  ] as const) {
    it(`終わった run（${result}）の後始末でも終わる。権限を直して起動し直すと ${label} になる`, T, async () => {
      const s = setup();
      s.tracker.add({ number: n, title, body, labels: ["ai:ready"] });
      s.tracker.denyLabels(() => started(s, n) && readStatus(join(dirOf(s, n), "out"))?.state === result);
      const { start } = await serve(s);
      for (let i = 0; i < 2; i++) {
        await assertRefused(start);
        assert.deepEqual(s.tracker.labelsOf(String(n)), ["ai:running"]);
        assert.equal(attemptsOf(s, n), 1);
        s.tracker.denyLabels();
      }

      s.tracker.allowLabels();
      const run = start();
      await until(() => s.tracker.labelsOf(String(n)).join() === label && (s.tracker.comments.get(String(n))?.length ?? 0) > 0, label);
      assert.equal(attemptsOf(s, n), 1);
      await run.stop();
    });
  }

  for (const [n, name, failure] of [
    [7, "5xx", { status: 500, text: "Server Error" }],
    [8, "rate limit の 403", { status: 403, headers: { "retry-after": "1" }, text: "You have exceeded a secondary rate limit" }],
  ] as const) {
    it(`ラベルの変更の失敗が ${name} なら、終わらずに次の tick でやり直す`, T, async () => {
      const s = setup();
      s.tracker.add({ number: n, title: "[ok]", body, labels: ["ai:ready"] });
      const { start, fake } = await serve(s);
      let left = 3;
      fake.respond = () => (left-- > 0 ? failure : null);
      const run = start();
      await until(() => s.tracker.labelsOf(String(n)).join() === "ai:review" || !run.running(), "review");
      assert.ok(run.running(), run.output());
      assert.ok(left < 0, "失敗を返した後に、やり直している");
      assert.ok(!run.output().includes("Read and write"), run.output());
      await run.stop();
    });
  }
});
