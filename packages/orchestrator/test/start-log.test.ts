import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { SNPA, T, setup, sleep, type Setup } from "./helpers.js";

/* `snpa start` が、issue を待ち始めたことを知らせるログ（docs/specs/issue-178.md） */

const here = dirname(fileURLToPath(import.meta.url));
const START = [SNPA, "start"];
const MESSAGE = "started; waiting for issues";
const TOKEN = "dummy-token-178";

const until = async (cond: () => boolean, what: () => string, ms = 30_000) => {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timeout: ${what()}`);
    await sleep(30);
  }
};
const children: ChildProcess[] = [];
after(() => children.forEach((c) => c.kill("SIGKILL")));

/** issue が 1 件も無い GitHub の REST API。listStatus で、一覧の取得を失敗させられる */
async function serve(listStatus = 200) {
  const fake = { lists: 0, apiBase: "" };
  const server = createServer((req, res) => {
    req.resume();
    const url = new URL(req.url!, "http://x");
    const isList = url.pathname.endsWith("/issues") && url.searchParams.has("labels");
    if (isList) fake.lists++;
    res.writeHead(isList ? listStatus : 404, { "Content-Type": "application/json" }).end("[]");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  after(() => {
    server.closeAllConnections();
    server.close();
  });
  fake.apiBase = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return fake;
}

function writeConfig(s: Setup, apiBase: string, over: Record<string, unknown> = {}): string {
  const path = join(s.root, "config.json");
  const { repo, ...rest } = s.config;
  writeFileSync(path, JSON.stringify({
    ...rest, repo: { ...repo, apiBase },
    proposer: { command: ["true", "proposer-secret-arg"] }, pollIntervalMs: 50, ...over,
  }));
  return path;
}

function run(s: Setup, args: string[], token: string | null = TOKEN) {
  const env: NodeJS.ProcessEnv = { ...process.env, GITHUB_TOKEN: token ?? undefined };
  if (token === null) delete env.GITHUB_TOKEN;
  const child = spawn(process.execPath, [...START, ...args], { cwd: s.root, env, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  let stdout = "";
  let stderr = "";
  child.stdout!.on("data", (b) => (stdout += b));
  child.stderr!.on("data", (b) => (stderr += b));
  let code: number | null | undefined;
  child.on("close", (c) => (code = c));
  const output = () => stdout + stderr;
  /** 標準出力のうち、JSON のログの行 */
  const logs = () =>
    stdout.split("\n").slice(0, -1).filter((l) => l.startsWith("{")).map((l) => JSON.parse(l) as Record<string, unknown>);
  const exitCode = async () => {
    await until(() => code !== undefined, () => `snpa start が終わらない:\n${output().slice(-2_000)}`);
    return code;
  };
  return {
    output,
    logs,
    started: () => logs().filter((l) => l.message === MESSAGE),
    exitCode,
    /** 条件が満たされるまで待つ。先に終わってしまったら失敗 */
    wait: async (cond: () => boolean) => {
      await until(() => cond() || code !== undefined, () => `条件を満たさない:\n${output().slice(-2_000)}`);
      assert.equal(code, undefined, `常駐せずに終わった:\n${output()}`);
    },
    stop: async () => {
      child.kill("SIGINT");
      assert.equal(await exitCode(), 0, output());
    },
  };
}

describe("待ち始めたことのログ", { concurrency: 4 }, () => {
  it("着手できる issue が無くても 1 行出て、確認を繰り返しても増えない。認証情報やほかの設定の値は含まない", T, async () => {
    const s = setup();
    const gh = await serve();
    // 相対パスの runsRoot は、絶対パスにして出す
    const p = run(s, [writeConfig(s, gh.apiBase, { runsRoot: "./runs" })]);
    await p.wait(() => gh.lists >= 3);
    await p.stop();

    assert.equal(p.started().length, 1, p.output());
    const { ts, ...line } = p.started()[0]!;
    assert.equal(new Date(ts as string).toISOString(), ts);
    assert.deepEqual(line, {
      level: "info", message: MESSAGE, repo: "o/r", label: "ai:ready", runsRoot: join(realpathSync(s.root), "runs"),
    });
    for (const secret of [TOKEN, s.config.repo.cloneUrl, "proposer-secret-arg"])
      assert.ok(!p.output().includes(secret), `${secret} を出さない:\n${p.output()}`);
  });

  it("labels.ready を変えた設定では、変えたラベル名が出る", T, async () => {
    const s = setup();
    const gh = await serve();
    const p = run(s, [writeConfig(s, gh.apiBase, { labels: { ...s.config.labels, ready: "bot:todo" } })]);
    await p.wait(() => gh.lists >= 2);
    await p.stop();
    assert.equal(p.started().length, 1, p.output());
    assert.equal(p.started()[0]!.label, "bot:todo");
  });

  it("前回の run の引き継ぎの後、最初の issue の確認より前に出る", T, async () => {
    const s = setup();
    // 読めない state.json があると、引き継ぎがエラーのログを出す
    mkdirSync(join(s.config.runsRoot, "issue-9"), { recursive: true });
    writeFileSync(join(s.config.runsRoot, "issue-9", "state.json"), "{ broken");
    const gh = await serve(500); // 確認のたびに、エラーのログが出る
    const p = run(s, [writeConfig(s, gh.apiBase)]);
    await p.wait(() => gh.lists >= 2);
    await p.stop();

    const messages = p.logs().map((l) => l.message);
    const at = messages.indexOf(MESSAGE);
    const recovered = messages.indexOf("state is unreadable; not recovering");
    assert.ok(recovered >= 0, p.output());
    assert.ok(at > recovered, `引き継ぎの後に出る:\n${p.output()}`);
    const checked = p.logs().findIndex((l, i) => i !== recovered && l.level === "error");
    assert.ok(checked >= 0, p.output());
    assert.ok(at < checked, `最初の確認より前に出る:\n${p.output()}`);
    assert.equal(p.started().length, 1, p.output());
  });
});

describe("最初の公開より前の形式の state.json（docs/specs/issue-248.md）", { concurrency: 2 }, () => {
  // 必須の項目はそろえ、以前の形式の値だけが違う state にする
  const base = {
    runId: "issue-9", issueId: "9", issueNumber: 9,
    branch: "ai/issue-9", baseSha: "0".repeat(40), specPath: "docs/specs/issue-9.md", stack: "node",
  };
  const start = async (state: Record<string, unknown>) => {
    const s = setup();
    const dir = join(s.config.runsRoot, "issue-9");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "state.json"), JSON.stringify(state));
    const gh = await serve();
    const p = run(s, [writeConfig(s, gh.apiBase)]);
    await p.wait(() => p.started().length >= 1 && gh.lists >= 2);
    await p.stop();
    return { p, path: join(dir, "state.json") };
  };

  it("awaiting_approval が残っていても起動は止めず、読めない記録として扱う", T, async () => {
    const state = { ...base, status: "awaiting_approval" };
    const { p, path } = await start(state);
    assert.ok(p.logs().some((l) => l.message === "state is unreadable; not recovering" && l.runId === "issue-9"), p.output());
    // 人が調べられるように、記録は書き換えない
    assert.equal(readFileSync(path, "utf8"), JSON.stringify(state));
  });

  it("pendingEscalation が残っていても起動は止めない", T, async () => {
    await start({ ...base, status: "done", pendingEscalation: "x" });
  });
});

describe("起動せずに終わるときは、待ち始めたことのログを出さない", { concurrency: 4 }, () => {
  const assertSilent = async (p: ReturnType<typeof run>, codes: number[]) => {
    const code = await p.exitCode();
    assert.ok(codes.includes(code!), `終了コード ${code}:\n${p.output()}`);
    assert.ok(!p.output().includes(MESSAGE), p.output());
  };

  it("--check", T, async () => {
    const s = setup();
    const gh = await serve();
    await assertSilent(run(s, ["--check", writeConfig(s, gh.apiBase)]), [0, 1]);
  });

  it("設定の誤り", T, async () => {
    const s = setup();
    await assertSilent(run(s, [writeConfig(s, "http://127.0.0.1:1", { concurrency: 0 })]), [2]);
  });

  it("GITHUB_TOKEN が無い", T, async () => {
    const s = setup();
    await assertSilent(run(s, [writeConfig(s, "http://127.0.0.1:1")], null), [2]);
  });

  it("proposer が無い", T, async () => {
    const s = setup();
    await assertSilent(run(s, [writeConfig(s, "http://127.0.0.1:1", { proposer: undefined })]), [2]);
  });

  it("runsRoot が別のリポジトリのもの", T, async () => {
    const s = setup();
    mkdirSync(s.config.runsRoot, { recursive: true });
    writeFileSync(join(s.config.runsRoot, "snpa-owner.json"), JSON.stringify({ apiBase: "http://127.0.0.1:1", owner: "o", name: "another" }));
    await assertSilent(run(s, [writeConfig(s, "http://127.0.0.1:1")]), [1]);
  });
});

it("docs/orchestrator.md に、このログの説明がある", () => {
  assert.ok(readFileSync(resolve(here, "../../../docs/orchestrator.md"), "utf8").includes(MESSAGE));
});
