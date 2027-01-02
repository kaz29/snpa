import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { basename, dirname, join, relative, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Labels } from "../src/orchestrator/config.js";
import { commandLineOf } from "../src/orchestrator/runner.js";
import { FakeTracker } from "./fakes.js";
import { FAKE_CLI, SNPA, T, body, dirOf, setup, sleep, stateOf, type Setup } from "./helpers.js";

/* 同じ runsRoot を複数の `snpa start` に使わせない（docs/specs/issue-177.md） */

const here = dirname(fileURLToPath(import.meta.url));
const START = [SNPA, "start"];
const STARTED = "started; waiting for issues";
const TOKEN = "dummy-token-177";

const until = async (cond: () => boolean, what: () => string, ms = 30_000) => {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timeout: ${what()}`);
    await sleep(30);
  }
};
const children: ChildProcess[] = [];
after(() => children.forEach((c) => c.kill("SIGKILL")));

/** FakeTracker を GitHub の REST API として見せる。--check が通るだけの応答も返す */
async function serve() {
  const gh = { tracker: new FakeTracker(), apiBase: "", lists: 0 };
  const answer = async (req: IncomingMessage, res: ServerResponse) => {
    let text = "";
    for await (const c of req) text += c;
    const send = (b: unknown) => res.setHeader("Content-Type", "application/json").end(JSON.stringify(b));
    const url = new URL(req.url!, "http://x");
    const path = url.pathname.replace(/\/{2,}/g, "/");
    if (path.endsWith("/graphql")) return send({ data: { repository: { id: "x" } } });
    if (path.endsWith("/labels") && !path.includes("/issues/")) return send(Object.values(Labels.parse({})).map((name) => ({ name })));
    const [, id, sub, name] = /\/issues(?:\/(\d+))?(?:\/(\w+))?(?:\/(.+))?$/.exec(path) ?? [];
    if (!path.includes("/issues")) return send([]);
    const issue = (i: { url: string; closedAt?: string | null }) => ({ ...i, html_url: i.url, closed_at: i.closedAt });
    if (!id) {
      gh.lists++;
      return send((await gh.tracker.listByLabel(url.searchParams.get("labels")!)).map(issue));
    }
    if (!sub) return send(issue(await gh.tracker.getIssue(id)));
    if (sub === "events") return send([]);
    if (sub === "comments") return send({ id: 1, body: "", user: null, html_url: "http://x" });
    await gh.tracker.setLabels(id, req.method === "DELETE" ? { remove: [decodeURIComponent(name!)] } : { add: JSON.parse(text).labels });
    send([]);
  };
  // 知らない issue を聞かれたら 404
  const server = createServer((req, res) => void answer(req, res).catch(() => res.writeHead(404).end("{}")));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  after(() => {
    server.closeAllConnections();
    server.close();
  });
  gh.apiBase = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return gh;
}

/** 持ち主の記録を内容で探せるように、ほかに現れない名前のリポジトリを使う */
const NAME = "kazrepo";

async function prepare(over: Record<string, unknown> = {}) {
  const gh = await serve();
  const s = setup(over, { repo: { apiBase: gh.apiBase, name: NAME } });
  gh.tracker = s.tracker;
  return { s, gh };
}

let configs = 0;
/** repo と top は設定の上書き */
function writeConfig(s: Setup, repo: Record<string, unknown> = {}, top: Record<string, unknown> = {}): string {
  const path = join(s.root, `config-${++configs}.json`);
  writeFileSync(path, JSON.stringify({
    ...s.config, repo: { ...s.config.repo, ...repo }, proposer: { command: ["true"] }, pollIntervalMs: 100, ...top,
  }));
  return path;
}

function run(s: Setup, args: string[], extraEnv: NodeJS.ProcessEnv = {}) {
  const child = spawn(process.execPath, [...START, ...args], { cwd: s.root, env: { ...process.env, GITHUB_TOKEN: TOKEN, ...extraEnv }, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  let stdout = "";
  let stderr = "";
  child.stdout!.on("data", (b) => (stdout += b));
  child.stderr!.on("data", (b) => (stderr += b));
  let code: number | null | undefined;
  child.on("close", (c) => (code = c));
  const output = () => stdout + stderr;
  const started = () => stdout.includes(STARTED);
  const exit = async () => {
    await until(() => code !== undefined, () => `終わらない:\n${output().slice(-3_000)}`);
    return code!;
  };
  return {
    child,
    output,
    exit,
    started,
    /** 起動したか、終わるまで待つ */
    settled: async () => {
      await until(() => started() || code !== undefined, () => `起動も終了もしない:\n${output().slice(-3_000)}`);
      return started() ? ("started" as const) : ("exited" as const);
    },
    waitStarted: async () => {
      await until(() => started() || code !== undefined, () => `起動しない:\n${output().slice(-3_000)}`);
      assert.ok(started(), `起動せずに終わった:\n${output()}`);
    },
    /** 起動せずに、0 以外で終わる */
    refused: async () => {
      await until(() => started() || code !== undefined, () => `起動も終了もしない:\n${output().slice(-3_000)}`);
      assert.ok(!started(), `起動してはいけない:\n${output()}`);
      assert.notEqual(await exit(), 0, output());
      assert.ok(!output().includes(TOKEN), "トークンを出さない");
      return output();
    },
    stop: async () => {
      child.kill("SIGINT");
      assert.equal(await exit(), 0, output());
    },
    kill: async () => {
      child.kill("SIGKILL");
      await exit();
    },
  };
}

/** 起動して、待ち始めたら止める */
async function startAndStop(s: Setup, config: string) {
  const p = run(s, [config]);
  await p.waitStarted();
  await p.stop();
}

/** dir 以下のファイル（相対パス → 内容） */
function files(dir: string, keep: (topName: string) => boolean = () => true): Record<string, string> {
  const found: Record<string, string> = {};
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (d === dir && !keep(e.name)) continue;
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) found[relative(dir, p)] = readFileSync(p, "utf8");
    }
  };
  if (existsSync(dir)) walk(dir);
  return found;
}
const isRun = (name: string) => /^issue-\d+$/.test(name);
const records = (s: Setup) => files(s.config.runsRoot, isRun);
/** run の記録以外で、runsRoot に置かれたファイル */
const rootFiles = (s: Setup) => files(s.config.runsRoot, (n) => !isRun(n) && n !== ".trash");
/** runsRoot に置かれたファイルのうち、リポジトリの名前を含むもの（持ち主の記録） */
const ownerFiles = (s: Setup, name = NAME) =>
  Object.entries(rootFiles(s)).filter(([, v]) => v.toLowerCase().includes(name.toLowerCase())).map(([k]) => k);

/** 出力に示された、runsRoot の中のファイル */
function shownFiles(s: Setup, output: string): string[] {
  const roots = [s.config.runsRoot, realpathSync(s.config.runsRoot)];
  return Object.keys(rootFiles(s)).filter((f) => roots.some((r) => output.includes(join(r, f))));
}

const assertShowsRoot = (s: Setup, output: string) => {
  assert.ok(output.includes(s.config.runsRoot) || output.includes(realpathSync(s.config.runsRoot)), `runsRoot の場所を示す:\n${output}`);
};
/** 直し方: 設定ごとに runsRoot を分ける */
const assertShowsFix = (output: string) => assert.match(output, /runsRoot.*(分け|別)|(分け|別).*runsRoot/s, output);
const assertShowsPid = (output: string, pid: number) => assert.match(output, new RegExp(`(?<![\\d.])${pid}(?!\\d)`), `相手の PID ${pid} を示す:\n${output}`);

const alive = (pid: number) => commandLineOf(pid) !== null;
const sandboxPid = (s: Setup, n: number) => Number(readFileSync(join(dirOf(s, n), "out", "sandbox.pid"), "utf8"));

/** 占有の記録の名前をしたディレクトリを置き、他の snpa start を調べる読み取りを失敗させる */
const makeUnreadableLock = (s: Setup) => mkdirSync(join(s.config.runsRoot, ".snpa-start-0.json"), { recursive: true });

/** runsRoot に置かれた占有の記録 */
const lockFiles = (s: Setup) => Object.keys(rootFiles(s)).filter((f) => f.startsWith(".snpa-start-"));

/** 1 つ目を起動し、sandbox が実行中のまま（gate）になるまで待つ */
async function startWithRunning(s: Setup, config = writeConfig(s)) {
  s.tracker.add({ number: 1, title: "[gate]", body, labels: ["ai:ready"] });
  const first = run(s, [config]);
  await first.waitStarted();
  const out = join(dirOf(s, 1), "out");
  await until(() => existsSync(join(out, "status.json")) && existsSync(join(out, "sandbox.pid")), () => `run が始まらない:\n${first.output()}`);
  return first;
}
const release = (s: Setup, n: number) => writeFileSync(join(dirOf(s, n), "out", "release"), "");

/** 出力の run が終わって、レビュー待ちになるまで待つ */
const review = async (s: Setup, n: number, p: ReturnType<typeof run>) =>
  until(() => s.tracker.labelsOf(String(n)).includes("ai:review"), () => `review にならない:\n${p.output()}`, 60_000);

describe("同じ runsRoot の 2 つ目の snpa start", { concurrency: 4 }, () => {
  it("理由と直し方を示して 0 以外で終わり、1 つ目の sandbox と記録は変わらない", T, async () => {
    const { s } = await prepare();
    const first = await startWithRunning(s);
    const pid = sandboxPid(s, 1);
    const before = records(s);

    const out = await run(s, [writeConfig(s)]).refused();
    assertShowsRoot(s, out);
    assertShowsPid(out, first.child.pid!);
    assertShowsFix(out);
    assert.ok(alive(pid), "1 つ目の sandbox は動き続ける");
    assert.deepEqual(records(s), before);

    // 1 つ目はそのまま最後まで動く
    release(s, 1);
    await review(s, 1, first);
    await first.stop();
  });

  it("リポジトリが違っても止め、1 つ目の run には触らない", T, async () => {
    const { s } = await prepare();
    const first = await startWithRunning(s);
    const pid = sandboxPid(s, 1);
    const before = records(s);

    const other = await serve();
    const out = await run(s, [writeConfig(s, { name: "another", apiBase: other.apiBase })]).refused();
    assertShowsRoot(s, out);
    assertShowsPid(out, first.child.pid!);
    assertShowsFix(out);
    assert.ok(alive(pid));
    assert.deepEqual(records(s), before);
    assert.equal(other.lists, 0, "issue を調べ始めない");
    release(s, 1);
    await first.stop();
  });

  for (const [how, runsRoot] of [
    ["相対パス", () => "./runs"],
    ["シンボリックリンク", (s: Setup) => {
      const link = join(s.root, "link");
      symlinkSync(s.config.runsRoot, link);
      return link;
    }],
  ] as const) {
    it(`${how}で書き方が違っても、同じ場所なら検出する`, T, async () => {
      const { s } = await prepare();
      const first = run(s, [writeConfig(s)]);
      await first.waitStarted();
      mkdirSync(s.config.runsRoot, { recursive: true });
      const out = await run(s, [writeConfig(s, {}, { runsRoot: runsRoot(s) })]).refused();
      assertShowsPid(out, first.child.pid!);
      await first.stop();
    });
  }

  it("同時に起動しても、両方は通らない", T, async () => {
    for (let i = 0; i < 3; i++) {
      const { s } = await prepare();
      const config = writeConfig(s);
      const both = [run(s, [config]), run(s, [config])];
      const outcomes = await Promise.all(both.map((p) => p.settled()));
      // 片方が起動した後で、もう片方も起動することがないかを少し待って確かめる
      await sleep(500);
      assert.ok(both.filter((p) => p.started()).length <= 1, both.map((p) => p.output()).join("\n---\n"));
      for (const [j, p] of both.entries()) {
        if (outcomes[j] === "started") await p.stop();
        else assert.notEqual(await p.exit(), 0, p.output());
      }
    }
  });

  it("強制終了の後に 2 つを同時に起動しても、両方は通らない", T, async () => {
    for (let i = 0; i < 3; i++) {
      const { s } = await prepare();
      const config = writeConfig(s);
      const dead = run(s, [config]);
      await dead.waitStarted();
      await dead.kill();

      const both = [run(s, [config]), run(s, [config])];
      const outcomes = await Promise.all(both.map((p) => p.settled()));
      await sleep(500);
      assert.ok(both.filter((p) => p.started()).length <= 1, both.map((p) => p.output()).join("\n---\n"));
      for (const [j, p] of both.entries()) if (outcomes[j] === "started") await p.stop();
      await startAndStop(s, config); // 後に何も残らない
    }
  });

  it("動いているかを確かめられなければ、理由を示して起動せず、何も残さず、記録を変えない", T, async () => {
    const { s, gh } = await prepare();
    putRun(s, 1, { owner: "o", repo: NAME, apiBase: gh.apiBase });
    makeUnreadableLock(s);
    const names = readdirSync(s.config.runsRoot).sort();
    const before = files(s.config.runsRoot);

    const out = await run(s, [writeConfig(s)]).refused();
    assertShowsRoot(s, out);
    assert.match(out, /確かめられ/);
    assert.match(out, /EISDIR/, "理由を示す");
    assert.deepEqual(readdirSync(s.config.runsRoot).sort(), names, "自分の占有の記録を残さない");
    assert.deepEqual(files(s.config.runsRoot), before);
    assert.equal(gh.lists, 0, "issue を調べ始めない");
  });

  for (const [what, broken] of [
    ["壊れている", "{ broken"],
    ["空", ""],
    ["知らない形", JSON.stringify({ version: 2, holder: { pid: 1 } })],
  ] as const) {
    it(`占有の記録が${what}なら、終わったものと決めつけず、記録の場所と消し方を示して起動しない`, T, async () => {
      const { s } = await prepare();
      const config = writeConfig(s);
      const first = await startWithRunning(s, config);
      const pid = sandboxPid(s, 1);
      const [lock] = lockFiles(s);
      assert.ok(lock, "占有の記録がある");
      writeFileSync(join(s.config.runsRoot, lock), broken);
      const before = records(s);

      const out = await run(s, [config]).refused();
      assert.match(out, /確かめられ/);
      assert.deepEqual(shownFiles(s, out), [lock], `記録の場所を示す:\n${out}`);
      assert.match(out, /消して/);
      assert.ok(alive(pid), "1 つ目の sandbox は動き続ける");
      assert.deepEqual(records(s), before);
      assert.deepEqual(lockFiles(s), [lock], "壊れた記録を消さず、自分の記録も残さない");

      release(s, 1);
      await first.kill();
      // 案内どおりに消せば、起動できる
      rmSync(join(s.config.runsRoot, lock));
      await startAndStop(s, config);
    });
  }

  for (const [what, prepareRoot, reason] of [
    ["runsRoot がファイル", (s: Setup) => writeFileSync(s.config.runsRoot, ""), /EEXIST|ENOTDIR|ディレクトリではありません/],
    ["runsRoot に書き込む権限が無い", (s: Setup) => {
      mkdirSync(s.config.runsRoot, { recursive: true });
      chmodSync(s.config.runsRoot, 0o555);
    }, /EACCES|EPERM/],
  ] as const) {
    // root は権限に関係なく書き込める
    const skip = what.includes("権限") && process.getuid?.() === 0;
    it(`${what}ときは、別の snpa start の問題とせず、場所と権限を確かめるように示す`, { ...T, skip }, async () => {
      const { s } = await prepare();
      rmSync(s.config.runsRoot, { recursive: true, force: true });
      prepareRoot(s);
      try {
        const out = await run(s, [writeConfig(s)]).refused();
        assertShowsRoot(s, out);
        assert.match(out, /書き込/);
        assert.match(out, /権限/);
        assert.match(out, reason, "理由を示す");
        assert.doesNotMatch(out, /動いているか/);
      } finally {
        chmodSync(s.config.runsRoot, 0o755);
      }
    });
  }

  it("runsRoot を分けた 2 つは、同時に動く", T, async () => {
    const { s } = await prepare();
    const first = run(s, [writeConfig(s)]);
    await first.waitStarted();
    const second = run(s, [writeConfig(s, { name: "another" }, { runsRoot: join(s.root, "runs2") })]);
    await second.waitStarted();
    await first.stop();
    await second.stop();
  });
});

describe("1 つ目が終わった後の起動し直し", { concurrency: 4 }, () => {
  it("SIGKILL の後、同じ設定で起動し直すと、run が続きから動く", T, async () => {
    const { s } = await prepare();
    const config = writeConfig(s);
    const first = await startWithRunning(s, config);
    await first.kill();
    const second = run(s, [config]);
    await second.waitStarted();
    // 残った sandbox を止めてから、起動し直す
    await until(() => readFileSync(join(dirOf(s, 1), "out", "attempt.txt"), "utf8") === "2", () => `再開しない:\n${second.output()}`);
    release(s, 1);
    await review(s, 1, second);
    await second.stop();
  });

  for (const [who, otherArgs] of [
    ["無関係のプロセス", null],
    ["別の runsRoot を使う snpa start", "start"],
  ] as const) {
    it(`残った PID が${who}に使われていても、起動できる`, T, async () => {
      const { s } = await prepare();
      const config = writeConfig(s);
      const first = run(s, [config]);
      await first.waitStarted();
      await first.kill();
      // macOS の ps は起動した時刻を秒までしか出さない。PID が使い回されるまでには秒が変わるので、それに合わせる
      await sleep(1_050 - (Date.now() % 1_000));

      let pid: number;
      if (otherArgs) {
        const other = run(s, [writeConfig(s, {}, { runsRoot: join(s.root, "runs2") })]);
        await other.waitStarted();
        pid = other.child.pid!;
      } else {
        const other = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
        children.push(other);
        pid = other.pid!;
      }
      // 記録の形式に依らず、1 つ目の PID が書かれた箇所を、生きている別のプロセスの PID に変える
      for (const [f, text] of Object.entries(rootFiles(s))) {
        writeFileSync(join(s.config.runsRoot, f), text.replace(new RegExp(`(?<!\\d)${first.child.pid}(?!\\d)`, "g"), String(pid)));
      }
      await startAndStop(s, config);
      assert.ok(alive(pid), "無関係のプロセスには触れない");
    });
  }
});

describe("持ち主のリポジトリ", { concurrency: 4 }, () => {
  it("run を作らずに止めた後でも、別のリポジトリでは起動せず、持ち主、場所、直し方、書き換えの手順を示す", T, async () => {
    const { s } = await prepare();
    await startAndStop(s, writeConfig(s));
    const before = files(s.config.runsRoot);

    const out = await run(s, [writeConfig(s, { name: "another" })]).refused();
    assertShowsRoot(s, out);
    assertShowsFix(out);
    assert.ok(out.includes(`o/${NAME}`), `持ち主を示す:\n${out}`);
    assert.match(out, /書き換え/);
    const shown = shownFiles(s, out);
    assert.ok(shown.some((f) => ownerFiles(s).includes(f)), `持ち主の記録の場所を示す:\n${out}`);
    assert.deepEqual(files(s.config.runsRoot), before);

    const readme = readFileSync(resolve(here, "../../cli/README.md"), "utf8");
    assert.ok(readme.includes(basename(shown.find((f) => ownerFiles(s).includes(f))!)), "README に持ち主の記録の場所がある");
  });

  for (const [what, repo] of [
    ["owner", { owner: "other" }],
    ["apiBase", { apiBase: "http://127.0.0.1:1" }],
  ] as const) {
    it(`repo.${what} だけが違っても、別のリポジトリとして止める`, T, async () => {
      const { s } = await prepare();
      await startAndStop(s, writeConfig(s));
      await run(s, [writeConfig(s, repo)]).refused();
    });
  }

  it("大文字小文字、apiBase の末尾の /、cloneUrl の違いは同じリポジトリとし、記録は書き換えない", T, async () => {
    const { s, gh } = await prepare();
    await startAndStop(s, writeConfig(s));
    const owner = ownerFiles(s);
    assert.ok(owner.length > 0, "持ち主を書き残す");
    const before = owner.map((f) => rootFiles(s)[f]);
    const cloneUrl = `${s.config.repo.cloneUrl}/`;
    await startAndStop(s, writeConfig(s, { owner: "O", name: NAME.toUpperCase(), apiBase: `${gh.apiBase}/`, cloneUrl }));
    assert.deepEqual(owner.map((f) => rootFiles(s)[f]), before);
  });

  it("持ち主の記録を人が新しい名前に書き換えると、その名前で起動でき、古い run の記録は判断に使わない", T, async () => {
    const { s } = await prepare();
    s.tracker.add({ number: 1, title: "[ok]", body, labels: ["ai:ready"] });
    const first = run(s, [writeConfig(s)]);
    await review(s, 1, first);
    await first.stop();

    const owner = ownerFiles(s);
    assert.ok(owner.length > 0, "持ち主を書き残す");
    for (const f of owner) writeFileSync(join(s.config.runsRoot, f), rootFiles(s)[f]!.replace(new RegExp(NAME, "gi"), "renamed"));
    await startAndStop(s, writeConfig(s, { name: "renamed" }));
    await run(s, [writeConfig(s)]).refused();
  });

  it("run が保持期間を過ぎてすべて消えた後も、別のリポジトリでは起動しない", T, async () => {
    const { s } = await prepare();
    s.tracker.add({ number: 1, title: "[ok]", body, labels: ["ai:ready"] });
    const config = writeConfig(s, {}, { sandbox: { ...s.config.sandbox, cleanIntervalMs: 100 } });
    const first = run(s, [config]);
    await review(s, 1, first);
    const issue = s.tracker.issues.get("1")!;
    issue.state = "closed";
    issue.closedAt = new Date(Date.now() - 30 * 24 * 60 * 60_000).toISOString();
    await until(() => !existsSync(dirOf(s, 1)), () => `run が消えない:\n${first.output()}`);
    await first.stop();
    await run(s, [writeConfig(s, { name: "another" })]).refused();
  });

  it("持ち主は recover() より前に書き残す", T, async () => {
    const { s } = await prepare();
    mkdirSync(dirOf(s, 9), { recursive: true });
    writeFileSync(join(dirOf(s, 9), "state.json"), "{ broken");
    // state.json は recover() が読む。読もうとしたところでプロセスを落とし、それより後の処理をさせない
    const hook = join(s.root, "die-on-state.mjs");
    writeFileSync(hook, [
      'import fs from "node:fs";',
      'import { syncBuiltinESMExports } from "node:module";',
      "const read = fs.readFileSync;",
      "fs.readFileSync = (path, ...rest) => {",
      '  if (/issue-9[\\/\\\\]state\\.json$/.test(String(path))) process.exit(70);',
      "  return read(path, ...rest);",
      "};",
      "syncBuiltinESMExports();",
    ].join("\n"));
    const first = run(s, [writeConfig(s)], { NODE_OPTIONS: `--import ${pathToFileURL(hook).href}` });
    await first.refused();
    assert.equal(await first.exit(), 70, first.output());
    rmSync(dirOf(s, 9), { recursive: true });
    await run(s, [writeConfig(s, { name: "another" })]).refused();
  });

  for (const broken of ["{ broken", "{}"]) {
    it(`持ち主の記録が壊れている（${broken}）と、記録の場所を示して起動せず、書き直さない`, T, async () => {
      const { s } = await prepare();
      const config = writeConfig(s);
      await startAndStop(s, config);
      const owner = ownerFiles(s);
      assert.ok(owner.length > 0, "持ち主を書き残す");
      for (const f of owner) writeFileSync(join(s.config.runsRoot, f), broken);

      const out = await run(s, [config]).refused();
      assert.ok(shownFiles(s, out).some((f) => owner.includes(f)), `記録の場所を示す:\n${out}`);
      for (const f of owner) assert.equal(rootFiles(s)[f], broken);

      const check = run(s, ["--check", config]);
      assert.equal(await check.exit(), 1, check.output());
      assert.ok(ngBlocks(check.output()).some((b) => owner.some((f) => b.includes(basename(f)))), check.output());
    });
  }
});

/** run の out/request.json だけを置く。github が undefined なら項目ごと省く。request が false なら request.json も置かない */
function putRun(s: Setup, n: number, github: Record<string, string> | undefined, request = true) {
  const out = join(dirOf(s, n), "out");
  mkdirSync(out, { recursive: true });
  if (request) writeFileSync(join(out, "request.json"), JSON.stringify({ runId: `issue-${n}`, ...(github ? { github } : {}) }));
  else writeFileSync(join(out, "cli.log"), "");
}

describe("持ち主の記録が無い、今ある runsRoot", { concurrency: 4 }, () => {
  it("別のリポジトリの run があれば、そのリポジトリを示して起動せず、記録を変えない", T, async () => {
    const { s, gh } = await prepare();
    putRun(s, 1, { owner: "x", repo: "one", apiBase: gh.apiBase });
    const before = files(s.config.runsRoot);
    const out = await run(s, [writeConfig(s)]).refused();
    assertShowsRoot(s, out);
    assert.ok(out.includes("x/one"), out);
    assert.match(out, /新し[いく][\s\S]*runsRoot|runsRoot[\s\S]*新し[いく]/);
    assert.deepEqual(files(s.config.runsRoot), before);
    // 止まったほうを、持ち主として書き残さない
    await startAndStop(s, writeConfig(s, { owner: "x", name: "one" }));
  });

  it("以前の名前の run で止まったとき、案内どおりに持ち主の記録を作ると、同じ runsRoot で起動できる", T, async () => {
    const { s, gh } = await prepare();
    putRun(s, 1, { owner: "o", repo: "old-name", apiBase: gh.apiBase });
    putRun(s, 2, { owner: "o", repo: NAME, apiBase: gh.apiBase });
    const config = writeConfig(s);
    const out = await run(s, [config]).refused();
    assert.match(out, /名前変更や移管/);
    assert.match(out, /すべて/, "別のリポジトリが混ざっているときは使えないことを示す");
    const path = /\S+snpa-owner\.json/.exec(out)?.[0];
    const content = /^\s*(\{.*\})\s*$/m.exec(out)?.[1];
    assert.ok(path && content, `記録の場所と中身を示す:\n${out}`);
    writeFileSync(path, content);
    await startAndStop(s, config);

    const readme = readFileSync(resolve(here, "../../cli/README.md"), "utf8");
    assert.match(readme, /\{"apiBase": .*"owner": .*"name": .*\}/, "README に持ち主の記録の形がある");
  });

  it("複数のリポジトリの記録が混ざっていれば、見つかったリポジトリをすべて示して起動しない", T, async () => {
    const { s, gh } = await prepare();
    putRun(s, 1, { owner: "o", repo: NAME, apiBase: gh.apiBase });
    putRun(s, 2, { owner: "x", repo: "one", apiBase: gh.apiBase });
    putRun(s, 3, { owner: "y", repo: "two", apiBase: gh.apiBase });
    const before = records(s);
    const out = await run(s, [writeConfig(s)]).refused();
    for (const repo of ["x/one", "y/two"]) assert.ok(out.includes(repo), `${repo}:\n${out}`);
    assert.deepEqual(records(s), before);
  });

  it("apiBase が違う run は、別のリポジトリのものとする", T, async () => {
    const { s } = await prepare();
    putRun(s, 1, { owner: "o", repo: NAME, apiBase: "https://ghe.example.com/api/v3" });
    await run(s, [writeConfig(s)]).refused();
  });

  for (const [what, put] of [
    ["request.json が無い", (s: Setup) => putRun(s, 1, undefined, false)],
    ["github が無い", (s: Setup) => putRun(s, 1, undefined)],
    ["apiBase が分からず owner と name が同じ", (s: Setup) => putRun(s, 1, { owner: "O", repo: NAME.toUpperCase() })],
  ] as const) {
    it(`${what} run は、それだけを理由に止めない`, T, async () => {
      const { s } = await prepare();
      put(s);
      await startAndStop(s, writeConfig(s));
    });
  }

  it("この変更より前の版で作った runsRoot で起動でき、途中の run が続きから動く", T, async () => {
    const { s } = await prepare({ sandbox: { cli: FAKE_CLI, killGraceMs: 8_000 } });
    s.tracker.add({ number: 1, title: "[slow_stop]", body, labels: ["ai:ready"] });
    // `snpa start` を通さずに作るので、持ち主の記録は無い
    await s.orch.tick();
    await until(() => existsSync(join(dirOf(s, 1), "out", "lifecycle.log")), () => "start");
    await s.orch.shutdown();
    assert.equal(stateOf(s, 1).status, "running");
    assert.deepEqual(Object.keys(rootFiles(s)), []);

    const p = run(s, [writeConfig(s)]);
    await review(s, 1, p);
    await p.stop();
  });
});

/** --check の出力のうち、NG の項目（続きの行を含む）。末尾のまとめ（「NG が N 件あります」）は項目ではない */
const ngBlocks = (output: string) => output.split(/\n(?=OK |注意 |NG |\n)/).filter((b) => b.startsWith("NG ") && !b.startsWith("NG が "));

describe("snpa start --check", { concurrency: 4 }, () => {
  /** doctor が通る sandbox.cli を使う設定 */
  const checkConfig = (s: Setup, repo: Record<string, unknown> = {}) =>
    writeConfig(s, repo, { sandbox: { ...s.config.sandbox, cli: [process.execPath, "-e", "0", "--"] } });
  const check = async (s: Setup, repo: Record<string, unknown> = {}) => {
    const p = run(s, ["--check", checkConfig(s, repo)]);
    return { code: await p.exit(), out: p.output() };
  };

  it("持ち主の記録を書かない", T, async () => {
    const { s } = await prepare();
    const r = await check(s);
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(files(s.config.runsRoot), {});
    await startAndStop(s, writeConfig(s, { name: "another" }));
  });

  it("別のリポジトリが使った runsRoot は NG", T, async () => {
    const { s } = await prepare();
    await startAndStop(s, writeConfig(s));
    const before = files(s.config.runsRoot);
    const r = await check(s, { name: "another" });
    assert.equal(r.code, 1, r.out);
    const ng = ngBlocks(r.out);
    assert.equal(ng.length, 1, r.out);
    assert.ok(ng[0]!.includes(`o/${NAME}`), r.out);
    assertShowsRoot(s, ng[0]!);
    assertShowsFix(ng[0]!);
    assert.deepEqual(files(s.config.runsRoot), before);
  });

  it("持ち主の記録が無くても、別のリポジトリの run があれば NG", T, async () => {
    const { s, gh } = await prepare();
    putRun(s, 1, { owner: "x", repo: "one", apiBase: gh.apiBase });
    putRun(s, 2, { owner: "y", repo: "two", apiBase: gh.apiBase });
    const before = files(s.config.runsRoot);
    const r = await check(s);
    assert.equal(r.code, 1, r.out);
    for (const repo of ["x/one", "y/two"]) assert.ok(ngBlocks(r.out).join("\n").includes(repo), r.out);
    assert.deepEqual(files(s.config.runsRoot), before);
  });

  it("動いているかを確かめられなくても NG にせず、注意として示し、何も変えない", T, async () => {
    const { s } = await prepare();
    makeUnreadableLock(s);
    const names = readdirSync(s.config.runsRoot).sort();
    const r = await check(s);
    assert.equal(r.code, 0, r.out);
    const warning = r.out.split(/\n(?=OK |注意 |NG |\n)/).find((b) => b.startsWith("注意 ") && /確かめられ/.test(b));
    assert.ok(warning, r.out);
    assertShowsRoot(s, warning);
    assert.match(warning, /EISDIR/, "理由を示す");
    assert.deepEqual(readdirSync(s.config.runsRoot).sort(), names);
  });

  it("占有の記録が壊れていれば、NG にせず、記録の場所を注意として示し、消さない", T, async () => {
    const { s } = await prepare();
    mkdirSync(s.config.runsRoot, { recursive: true });
    const lock = ".snpa-start-0.json";
    writeFileSync(join(s.config.runsRoot, lock), "{ broken");
    const r = await check(s);
    assert.equal(r.code, 0, r.out);
    const warning = r.out.split(/\n(?=OK |注意 |NG |\n)/).find((b) => b.startsWith("注意 ") && b.includes(lock));
    assert.ok(warning, r.out);
    assert.match(warning, /確かめられ/);
    assert.deepEqual(lockFiles(s), [lock]);
  });

  it("runsRoot がまだ無ければ、snpa start の起動時に作ることを示す", T, async () => {
    const { s } = await prepare();
    rmSync(s.config.runsRoot, { recursive: true, force: true });
    const r = await check(s);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /まだ無いので、snpa start の起動時に作ります/);
    assert.ok(!existsSync(s.config.runsRoot));
  });

  it("同じ runsRoot の snpa start が動いていても、NG にせず、PID を示して注意にとどめる", T, async () => {
    const { s } = await prepare();
    const first = await startWithRunning(s);
    const pid = sandboxPid(s, 1);
    const before = records(s);
    const r = await check(s);
    assert.equal(r.code, 0, r.out);
    const warnings = r.out.split(/\n(?=OK |注意 |NG |\n)/).filter((b) => b.startsWith("注意 "));
    assert.ok(warnings.length > 0, r.out);
    assertShowsPid(warnings.join("\n"), first.child.pid!);
    assert.ok(alive(pid));
    assert.deepEqual(records(s), before);
    // 点検の後も、2 つ目は起動できないまま
    await run(s, [writeConfig(s)]).refused();
    release(s, 1);
    await first.stop();
  });
});

it("packages/cli/README.md に、複数のリポジトリを動かす方法がある", () => {
  const readme = readFileSync(resolve(here, "../../cli/README.md"), "utf8");
  assert.match(readme, /複数のリポジトリ/);
  for (const word of [/runsRoot.*(分け|別)|(分け|別).*runsRoot/, /concurrency/, /書き換え/]) assert.match(readme, word);
});
