import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { writeStop } from "@snpa/common";
import { TrackerPermissionError } from "../src/orchestrator/ports.js";
import { FAKE_CLI, body, dirOf, reply, setup, sleep, stateOf, type Setup } from "./helpers.js";

/* `snpa start` が herdr に伝える状態（docs/specs/issue-180.md）。本物の herdr の代わりに、引数と環境変数を記録するコマンドを使う */

const START = process.env.SNPA_CLI ? [process.env.SNPA_CLI, "start"] : ["--import", "tsx", resolve(dirname(fileURLToPath(import.meta.url)), "../src/main.ts")];
const T = { timeout: 90_000 };
/** シェルを通すと壊れる文字を含むペインの ID */
const PANE = "w1:p2 $HOME;'x'";
const SECRETS = { GITHUB_TOKEN: "ghp-secret-token", CLAUDE_CODE_OAUTH_TOKEN: "oauth-secret-value", ANTHROPIC_API_KEY: "api-secret-value" };

const children: ChildProcess[] = [];
const servers: Server[] = [];
const hungPids: string[] = [];
after(() => {
  for (const c of children) c.kill("SIGKILL");
  for (const s of servers) s.close();
  for (const file of hungPids) {
    if (!existsSync(file)) continue;
    for (const pid of readFileSync(file, "utf8").split("\n").filter(Boolean)) {
      try {
        process.kill(Number(pid), "SIGKILL");
      } catch {
        /* もう無い */
      }
    }
  }
});

async function until(cond: () => boolean, what: () => string, ms = 30_000) {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timeout: ${what()}`);
    await sleep(30);
  }
}

interface Call {
  args: string[];
  env: Record<string, string>;
}

const jsonl = <V>(path: string): V[] =>
  existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as V) : [];

/** 偽の herdr。呼ばれるたびに引数と環境変数を 1 行で記録する */
function fakeHerdr(s: Setup, mode: "ok" | "fail" | "hang" = "ok") {
  const dir = join(s.root, "herdr bin"); // パスの空白も、そのまま呼べる
  mkdirSync(dir, { recursive: true });
  const bin = join(dir, "herdr");
  const log = join(s.root, "herdr.jsonl");
  const pids = join(s.root, "herdr.pids");
  hungPids.push(pids);
  writeFileSync(bin, `#!${process.execPath}
const { appendFileSync } = require("node:fs");
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args: process.argv.slice(2), env: process.env }) + "\\n");
const mode = ${JSON.stringify(mode)};
if (mode === "fail") { console.error("herdr: broken"); process.exit(1); }
if (mode === "hang") { // SIGTERM でも終わらない
  appendFileSync(${JSON.stringify(pids)}, process.pid + "\\n");
  process.on("SIGTERM", () => {});
  setTimeout(() => process.exit(0), 60_000);
}
`);
  chmodSync(bin, 0o755);
  return { bin, dir, calls: () => jsonl<Call>(log) };
}
type Herdr = ReturnType<typeof fakeHerdr>;

interface Report {
  command: string;
  pane: string;
  flags: Record<string, string>;
}
function parseCall({ args }: Call): Report {
  const [group, command, pane, ...rest] = args;
  assert.equal(group, "pane", args.join(" "));
  const flags: Record<string, string> = {};
  for (let i = 0; i < rest.length; i += 2) flags[rest[i]!] = rest[i + 1]!;
  return { command: command!, pane: pane!, flags };
}

/** herdr が受け付けるもの。前回以下の --seq の報告は無視される */
function accepted(herdr: Herdr): Report[] {
  let last = -1n;
  return herdr.calls().map(parseCall).filter((r) => {
    assert.match(r.flags["--seq"] ?? "", /^\d+$/, "--seq は整数");
    const seq = BigInt(r.flags["--seq"]!);
    if (seq <= last) return false;
    last = seq;
    return true;
  });
}

/** herdr が今表示している内容。「状態 メッセージ」か release */
const view = (r: Report) => (r.command === "release-agent" ? "release" : [r.flags["--state"], r.flags["--message"]].filter(Boolean).join(" "));
const views = (herdr: Herdr) => accepted(herdr).map(view);
const shows = (herdr: Herdr, expected: string, ms = 15_000) =>
  until(() => views(herdr).at(-1) === expected, () => `「${expected}」になる。今まで: ${JSON.stringify(views(herdr))}`, ms);

/** FakeTracker を GitHub の REST API として見せる */
async function serve(s: Setup) {
  const counts = { list: 0 };
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const c of req) text += c;
    const url = new URL(req.url!, "http://x");
    const [, id, sub, name] = /\/issues(?:\/(\d+))?(?:\/(\w+))?(?:\/(.+))?$/.exec(url.pathname) ?? [];
    const gh = (i: { number: number; title: string; body: string; url: string; state: string; labels: string[] }) => ({ ...i, html_url: i.url });
    const send = (b: unknown) => res.setHeader("Content-Type", "application/json").end(JSON.stringify(b));
    try {
      if (!id) {
        counts.list++;
        return send((await s.tracker.listByLabel(url.searchParams.get("labels")!)).map(gh));
      }
      if (!sub) return send(gh(await s.tracker.getIssue(id)));
      if (sub === "events") return send([]);
      if (sub === "comments") return send({ id: 1, body: "", user: null, html_url: "http://x" });
      await s.tracker.setLabels(id, req.method === "DELETE" ? { remove: [decodeURIComponent(name!)] } : { add: JSON.parse(text).labels });
      send([]);
    } catch (e) {
      res.statusCode = e instanceof TrackerPermissionError ? 403 : 404;
      send({ message: (e as Error).message });
    }
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { apiBase: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, counts };
}

interface Options {
  /** 環境変数の上書き。undefined は外す */
  env?: Record<string, string | undefined>;
  config?: Record<string, unknown>;
  args?: string[];
}

/** `snpa start` を起動する準備をする。戻り値の start を呼ぶたびに、1 つ起動する */
async function prepare(s: Setup, herdr: Herdr, { env = {}, config = {}, args = [] }: Options = {}) {
  const { apiBase, counts } = await serve(s);
  const configPath = join(s.root, "config.json");
  const { repo, ...rest } = s.config;
  writeFileSync(configPath, JSON.stringify({ ...rest, repo: { ...repo, apiBase }, proposer: { command: ["true"] }, pollIntervalMs: 100, ...config }));

  // このテストを herdr の中で動かしても、本物には伝えない
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("HERDR_")));
  const full = {
    ...base, ...SECRETS,
    PATH: `${herdr.dir}:${process.env.PATH}`,
    HERDR_ENV: "1", HERDR_BIN_PATH: herdr.bin, HERDR_PANE_ID: PANE,
    ...env,
  };
  const start = () => {
    const child = spawn(process.execPath, [...START, ...args, configPath], { env: full, stdio: ["ignore", "pipe", "pipe"] });
    children.push(child);
    let out = "";
    child.stdout!.on("data", (b) => (out += b));
    child.stderr!.on("data", (b) => (out += b));
    const exited = new Promise<number | null>((r) => child.on("close", (code) => r(code)));
    /** 終了の合図を送り、時間内に終わることを確かめる */
    const stop = async (signal: NodeJS.Signals = "SIGTERM", ms = 15_000) => {
      child.kill(signal);
      const code = await Promise.race([exited, sleep(ms).then(() => "まだ動いている" as const)]);
      assert.equal(code, 0, out);
    };
    return { child, exited, stop, output: () => out };
  };
  return { start, counts };
}

const release = (s: Setup, n: number) => writeFileSync(join(dirOf(s, n), "out", "release"), "");
const statusOf = (s: Setup, n: number) => (existsSync(join(dirOf(s, n), "state.json")) ? stateOf(s, n).status : null);
const add = (s: Setup, n: number, title: string) => s.tracker.add({ number: n, title, body, labels: ["ai:ready"] });
const reviewed = (s: Setup, n: number) =>
  until(() => s.tracker.labelsOf(String(n)).includes("ai:review"), () => `issue-${n} が ai:review になる`);

describe("herdr への状態の報告", { concurrency: 4 }, () => {
  it("質問で止まると blocked、回答して再開すると working、すべて終わると idle を伝える", T, async () => {
    const s = setup();
    const herdr = fakeHerdr(s);
    const { start } = await prepare(s, herdr);
    const p = start();
    await shows(herdr, "idle");
    assert.equal(views(herdr)[0], "idle", "最初の状態");

    add(s, 12, "[blocked_gate] 秘密の題名");
    await shows(herdr, "blocked 回答待ち 1 件: issue-12");
    reply(s, 12);
    await shows(herdr, "working 実行中 1 件: issue-12");
    release(s, 12);
    await shows(herdr, "idle");
    await reviewed(s, 12);
    await p.stop();
    assert.equal(views(herdr).at(-1), "release");

    for (const call of herdr.calls()) {
      const { command, pane, flags } = parseCall(call);
      assert.equal(pane, PANE, "シェルを通さずに、そのまま渡す");
      assert.equal(flags["--source"], "snpa");
      assert.equal(flags["--agent"], "snpa");
      const expected = command === "release-agent"
        ? ["--agent", "--seq", "--source"]
        : flags["--state"] === "idle"
          ? ["--agent", "--seq", "--source", "--state"]
          : ["--agent", "--message", "--seq", "--source", "--state"];
      assert.deepEqual(Object.keys(flags).sort(), expected, `${command} ${flags["--state"] ?? ""}`);
      // 送るのは、状態、件数、runId だけ。質問と題名は入れない
      const text = call.args.join(" ");
      assert.doesNotMatch(text, /秘密の題名|ページサイズ|不明点|最大50|指示書/);
      // 認証情報は、名前を変えても渡さない
      for (const [name, value] of Object.entries(SECRETS)) {
        assert.equal(call.env[name], undefined, `${name} を渡している`);
        assert.ok(!Object.values(call.env).some((v) => v.includes(value)), `${name} の値を渡している`);
      }
    }
  });

  it("回答待ちと実行中の両方があれば blocked。回答待ちが増えれば、件数と runId を伝え直す", T, async () => {
    const s = setup();
    const herdr = fakeHerdr(s);
    const { start } = await prepare(s, herdr);
    add(s, 1, "[gate]");
    const p = start();
    await shows(herdr, "working 実行中 1 件: issue-1");
    add(s, 2, "[blocked]");
    await shows(herdr, "blocked 回答待ち 1 件: issue-2");
    assert.equal(statusOf(s, 1), "running");
    add(s, 3, "[blocked]");
    await shows(herdr, "blocked 回答待ち 2 件: issue-2, issue-3");
    await p.stop();
    assert.equal(views(herdr).at(-1), "release");
  });

  it("回答案の作成が終わらなくても、数秒以内に blocked を伝える", T, async () => {
    const s = setup();
    const herdr = fakeHerdr(s);
    const { start } = await prepare(s, herdr, {
      config: { proposer: { command: [process.execPath, "-e", "setTimeout(() => console.log('[]'), 40000)"] } },
    });
    add(s, 4, "[blocked]");
    const p = start();
    await shows(herdr, "blocked 回答待ち 1 件: issue-4", 20_000);
    p.child.kill("SIGKILL");
  });

  it("自動の再試行を待つ間は working のまま。再起動しても working", T, async () => {
    const s = setup({ retryBackoffMs: 600_000 });
    const herdr = fakeHerdr(s);
    const { start } = await prepare(s, herdr);
    add(s, 5, "[flaky]");
    const first = start();
    await until(() => statusOf(s, 5) === "retry_wait", () => "retry_wait");
    await shows(herdr, "working 実行中 1 件: issue-5");
    await sleep(1_500);
    assert.equal(views(herdr).at(-1), "working 実行中 1 件: issue-5");
    assert.ok(!views(herdr).some((v) => v.startsWith("blocked")), JSON.stringify(views(herdr)));
    await first.stop();

    const before = herdr.calls().length;
    const second = start();
    await until(() => herdr.calls().length > before, () => "再起動後の報告");
    assert.equal(view(parseCall(herdr.calls()[before]!)), "working 実行中 1 件: issue-5");
    await second.stop();
  });

  it("回答待ちを残して再起動すると blocked を伝える。--seq は再起動の前より大きい", T, async () => {
    const s = setup();
    const herdr = fakeHerdr(s);
    const { start } = await prepare(s, herdr);
    add(s, 6, "[blocked]");
    const first = start();
    await shows(herdr, "blocked 回答待ち 1 件: issue-6");
    await first.stop();

    const before = herdr.calls().length;
    const second = start();
    await until(() => herdr.calls().length > before, () => "再起動後の報告");
    assert.equal(view(parseCall(herdr.calls()[before]!)), "blocked 回答待ち 1 件: issue-6", "引き継ぎの後の最初の状態");
    await second.stop();

    const seqs = herdr.calls().map((c) => BigInt(parseCall(c).flags["--seq"]!));
    assert.ok(seqs.every((v, i) => i === 0 || v > seqs[i - 1]!), `増え続ける: ${seqs.join(", ")}`);
  });

  it("未解決の停止の基準は snpa reply の一覧と同じ（state.json の無い run も数える）", T, async () => {
    const s = setup();
    const herdr = fakeHerdr(s);
    const { start } = await prepare(s, herdr);
    s.tracker.add({ number: 7, title: "state の無い run", body });
    writeStop(dirOf(s, 7), {
      runId: "issue-7", createdAt: new Date().toISOString(), kind: "needs_human", message: "停止の理由は送らない", allowedActions: ["abort"],
    });
    const p = start();
    await shows(herdr, "blocked 回答待ち 1 件: issue-7");
    assert.doesNotMatch(JSON.stringify(herdr.calls().map((c) => c.args)), /停止の理由|state の無い/);
    await p.stop();
  });

  it("状態もメッセージも変わらなければ、issue の確認を繰り返しても呼ばない", T, async () => {
    const s = setup();
    const herdr = fakeHerdr(s);
    const { start, counts } = await prepare(s, herdr);
    add(s, 8, "[blocked]");
    const p = start();
    await shows(herdr, "blocked 回答待ち 1 件: issue-8");
    await sleep(500);
    const [calls, listed] = [herdr.calls().length, counts.list];
    await sleep(3_000);
    // 応答が遅いと、この間の確認が少なくなるので、回数がそろうまで待つ
    await until(() => counts.list >= listed + 5, () => `issue の確認を繰り返している（${counts.list - listed} 回）`);
    assert.equal(herdr.calls().length, calls, JSON.stringify(views(herdr)));
    await p.stop();
  });

  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    it(`${sig} で終わるときに、伝えた状態を取り消す`, T, async () => {
      const s = setup();
      const herdr = fakeHerdr(s);
      const { start } = await prepare(s, herdr);
      add(s, 9, "[gate]");
      const p = start();
      await shows(herdr, "working 実行中 1 件: issue-9");
      await p.stop(sig);
      assert.equal(views(herdr).at(-1), "release");
      assert.equal(views(herdr).filter((v) => v === "release").length, 1);
    });
  }

  it("状態ラベルを変える権限が無くて終わるときも、状態を取り消す", T, async () => {
    const s = setup();
    const herdr = fakeHerdr(s);
    const { start } = await prepare(s, herdr);
    const p = start();
    await shows(herdr, "idle");
    s.tracker.denyLabels();
    add(s, 10, "[ok]");
    assert.equal(await p.exited, 1, p.output());
    assert.equal(views(herdr).at(-1), "release");
  });

  const incomplete: [string, Record<string, string | undefined>][] = [
    ["HERDR_ENV が無い", { HERDR_ENV: undefined }],
    ["HERDR_ENV が 1 でない", { HERDR_ENV: "0" }],
    ["HERDR_BIN_PATH が無い", { HERDR_BIN_PATH: undefined }],
    ["HERDR_PANE_ID が無い", { HERDR_PANE_ID: undefined }],
    ["HERDR_PANE_ID が空", { HERDR_PANE_ID: "" }],
  ];
  for (const [name, env] of incomplete) {
    it(`${name}ときは、コマンドを呼ばない`, T, async () => {
      const s = setup();
      const herdr = fakeHerdr(s);
      const { start } = await prepare(s, herdr, { env });
      add(s, 11, "[blocked]");
      const p = start();
      await until(() => s.tracker.labelsOf("11").includes("ai:blocked"), () => "ai:blocked");
      await sleep(500);
      await p.stop();
      assert.deepEqual(herdr.calls(), []);
    });
  }

  it("--check では、コマンドを呼ばない", T, async () => {
    const s = setup();
    const herdr = fakeHerdr(s);
    const { start } = await prepare(s, herdr, { args: ["--check"] });
    const p = start();
    await p.exited;
    assert.match(p.output(), /sandbox\.cli/, "点検は行っている");
    assert.deepEqual(herdr.calls(), []);
  });

  it("コマンドが無くても、run は最後まで進み、終了できる。warn のログは繰り返さない", T, async () => {
    const s = setup();
    const herdr = fakeHerdr(s);
    const { start } = await prepare(s, herdr, { env: { HERDR_BIN_PATH: join(s.root, "no-such-herdr") } });
    const p = start();
    await until(() => herdrWarnings(p.output()).length > 0, () => `warn のログ: ${p.output()}`, 15_000);
    add(s, 13, "[gate]");
    await until(() => statusOf(s, 13) === "running" && existsSync(join(dirOf(s, 13), "out", "status.json")), () => "running");
    await sleep(3_000); // 状態の変化を伝えようとして、もう一度失敗する
    release(s, 13);
    await reviewed(s, 13);
    await sleep(3_000);
    assert.equal(herdrWarnings(p.output()).length, 1, p.output());
    await p.stop();
  });

  it("コマンドが失敗し続けても、run は最後まで進み、終了できる。warn のログは繰り返さない", T, async () => {
    const s = setup();
    const herdr = fakeHerdr(s, "fail");
    const { start } = await prepare(s, herdr);
    const p = start();
    await until(() => herdr.calls().length >= 1, () => "1 回目");
    add(s, 14, "[gate]");
    await until(() => herdr.calls().some((c) => c.args.includes("working")), () => "状態が変われば、また伝える", 15_000);
    release(s, 14);
    await reviewed(s, 14);
    await until(() => herdr.calls().filter((c) => c.args.includes("idle")).length >= 2, () => "idle に戻る", 15_000);
    await sleep(500);
    assert.equal(herdrWarnings(p.output()).length, 1, p.output());
    await p.stop();
  });

  it("コマンドが終わらなくても、run は最後まで進み、終了できる", T, async () => {
    const s = setup();
    const herdr = fakeHerdr(s, "hang");
    const { start } = await prepare(s, herdr);
    add(s, 15, "[ok]");
    const p = start();
    await reviewed(s, 15);
    await until(() => herdrWarnings(p.output()).length > 0, () => `時間切れの warn のログ: ${p.output()}`, 20_000);
    await p.stop();
  });

  it("sandbox と proposer には、HERDR_ で始まる環境変数を渡さない", T, async () => {
    const s = setup();
    const herdr = fakeHerdr(s);
    const log = join(s.root, "envs.jsonl");
    const record = `require("node:fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify({ who: process.argv[1] === undefined ? "?" : "proposer", env: process.env }) + "\\n")`;
    const preload = join(s.root, "record-env.mjs");
    writeFileSync(preload, `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ who: "sandbox " + process.argv[2], env: process.env }) + "\\n");
`);
    const proposer = join(s.root, "proposer.cjs");
    writeFileSync(proposer, `${record};\nconsole.log("[]");\n`);
    const [node, ...cli] = FAKE_CLI;
    const options: Options = {
      env: { HERDR_SOCKET_PATH: "/tmp/herdr.sock" },
      config: {
        sandbox: { ...s.config.sandbox, cli: [node, "--import", pathToFileURL(preload).href, ...cli], cleanIntervalMs: 100 },
        proposer: { command: [process.execPath, proposer] },
      },
    };
    const seen = () => jsonl<{ who: string; env: Record<string, string> }>(log);
    const has = (who: string) => seen().some((r) => r.who === who);

    const checking = (await prepare(s, herdr, { ...options, args: ["--check"] })).start();
    await checking.exited;
    assert.ok(has("sandbox doctor") && has("proposer"), checking.output());

    const before = seen().length;
    const { start } = await prepare(s, herdr, options);
    add(s, 16, "[blocked]");
    const p = start();
    await until(() => seen().slice(before).some((r) => r.who === "proposer"), () => "proposer");
    s.tracker.close("16");
    reply(s, 16);
    add(s, 17, "[ok]");
    await reviewed(s, 17);
    s.tracker.close("17");
    await until(() => has("sandbox clean"), () => "clean");
    await p.stop();

    assert.ok(has("sandbox run"));
    for (const { who, env } of seen()) {
      assert.deepEqual(Object.keys(env).filter((k) => k.startsWith("HERDR_")), [], who);
      assert.equal(env.GITHUB_TOKEN, SECRETS.GITHUB_TOKEN, `${who}: ほかの環境変数は引き継ぐ`);
    }
  });
});

/** herdr への報告の失敗を知らせる warn のログ */
function herdrWarnings(output: string): string[] {
  return output.split("\n").filter((l) => l.includes('"level":"warn"') && /herdr/i.test(l));
}
