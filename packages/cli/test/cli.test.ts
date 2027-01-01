import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { Labels } from "../../orchestrator/src/orchestrator/config.js";

/** SNPA_CLI で、配布物の入口に替えられる（pnpm test:package） */
const BIN = process.env.SNPA_CLI ?? resolve(import.meta.dirname, "../bin/snpa.mjs");
const tmp = () => mkdtempSync(join(tmpdir(), "snpa-cli-"));
/** リポジトリの外から起動する。どこからでも動くことを兼ねて確かめる */
const snpa = (args: string[], opts: { env?: Record<string, string>; input?: string } = {}) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd: tmpdir(), encoding: "utf8", input: opts.input ?? "", env: { ...process.env, GITHUB_TOKEN: "dummy-token", ...opts.env } });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
/** 引数を記録して終わる偽のコマンド */
function fakeClaude(script: string) {
  const bin = join(tmp(), "claude");
  writeFileSync(bin, `#!${process.execPath}\n${script}\n`, { mode: 0o755 });
  return bin;
}

describe("snpa コマンドの振り分け", () => {
  it("--version は package.json の版を出す", () => {
    const { version } = JSON.parse(readFileSync(resolve(import.meta.dirname, "../package.json"), "utf8"));
    assert.deepEqual(snpa(["--version"]), { code: 0, out: `${version}\n`, err: "" });
  });

  it("使い方には、status の <dir>... と --all、--projects-dir が出る", () => {
    const { out } = snpa(["--help"]);
    for (const part of [/snpa status[^\n]*<dir>\.\.\./, /snpa status --all/, /snpa status[^\n]*--follow/, /--projects-dir/]) assert.match(out, part);
    assert.match(out, /snpa status[^\n]*--all[^\n]*--projects-dir|--projects-dir[^\n]*snpa status|snpa status[^]{0,120}--projects-dir/);
  });

  it("使い方には、sandbox とオーケストレーターの両方のコマンドが出る", () => {
    const help = snpa(["--help"]);
    assert.equal(help.code, 0, help.err);
    for (const c of ["snpa run --spec", "snpa doctor", "snpa start", "snpa reply", "snpa report", "snpa propose", "snpa watch", "snpa skill install"]) assert.ok(help.out.includes(c), c);
    for (const args of [[], ["strat"]]) {
      const r = snpa(args);
      assert.equal(r.code, 30, args.join(" "));
      assert.match(r.err, /snpa start/);
    }
  });

  it("status --follow は、使い方と文書に載っている", () => {
    assert.match(snpa(["--help"]).out, /snpa status.*--follow/);
    for (const doc of ["../README.md", "../../../docs/human-cli.md"]) assert.match(readFileSync(resolve(import.meta.dirname, doc), "utf8"), /status --follow/, doc);
  });

  it("sandbox のコマンドは、オプションが先でもそのまま渡す", () => {
    const dir = tmp();
    const list = snpa(["--stacks-dir", dir, "stacks", "list"]);
    assert.equal(list.code, 0, list.err);
    assert.match(list.out, /^node-pnpm\t/m);
    assert.equal(snpa(["run"]).code, 30);
  });

  it("report: run の記録を集計する。場所の誤りは、0 件とは表示しない", () => {
    const root = tmp();
    mkdirSync(join(root, "issue-1"));
    const text = snpa(["report", root]);
    assert.equal(text.code, 0, text.err);
    assert.match(text.out, /run 1 件/);
    assert.equal(JSON.parse(snpa(["report", "--json", root]).out).total.runs, 1);
    for (const args of [[], [join(root, "none")], [root, "x"], ["--jsn", root]]) assert.equal(snpa(["report", ...args]).code, 1, args.join(" "));
  });

  it("start: 引数と設定の誤りは 2", () => {
    assert.equal(snpa(["start"]).code, 2);
    const path = join(tmp(), "config.json");
    writeFileSync(path, "{}");
    const r = snpa(["start", path]);
    assert.equal(r.code, 2);
    assert.match(r.err, /設定が不正です/);
    assert.doesNotMatch(r.err, /sandbox/, "sandbox は省略できる");
  });

  it("start --all: 使い方に載っていて、各プロジェクトの sandbox.cli は省略でき、proposer の snpa は自身になる", () => {
    assert.match(snpa(["--help"]).out, /snpa start --all/);
    const dir = tmp();
    const claude = fakeClaude(`console.log("9.9.9 (fake)")`);
    for (const name of ["order-api", "user-api"]) {
      mkdirSync(join(dir, name));
      writeFileSync(join(dir, name, "config.yaml"), JSON.stringify({
        repo: { owner: "o", name, cloneUrl: join(dir, "none"), apiBase: "http://127.0.0.1:9" },
        proposer: { command: ["snpa", "propose", "claude", "--claude-bin", claude] },
      }));
    }
    const r = snpa(["start", "--all", "--projects-dir", dir, "--check"], { env: { CLAUDE_CODE_OAUTH_TOKEN: "", ANTHROPIC_API_KEY: "" } });
    assert.equal(r.code, 1, r.err);
    assert.equal(r.out.match(/^OK {3}proposer\.command: .*claude 9\.9\.9/gm)?.length, 2, r.out);
    assert.equal(r.out.match(/^NG {3}sandbox\.cli: doctor が通りません/gm)?.length, 2, r.out);
  });

  it("start --check: sandbox.cli を省略し、proposer に snpa と書くと、動いている snpa 自身を使う", () => {
    const dir = tmp();
    const claude = fakeClaude(`console.log("9.9.9 (fake)")`);
    const path = join(dir, "config.json");
    writeFileSync(path, JSON.stringify({
      repo: { owner: "o", name: "r", cloneUrl: join(dir, "none"), apiBase: "http://127.0.0.1:9" },
      runsRoot: join(dir, "runs"),
      proposer: { command: ["snpa", "propose", "claude", "--claude-bin", claude] },
    }));
    // PATH に snpa が無くても動く
    const r = snpa(["start", "--check", path], { env: { CLAUDE_CODE_OAUTH_TOKEN: "" , ANTHROPIC_API_KEY: "" } });
    assert.equal(r.code, 1, r.err);
    assert.match(r.out, /^OK {3}proposer\.command: .*claude 9\.9\.9/m);
    assert.match(r.out, /^NG {3}sandbox\.cli: doctor が通りません\n[\s\S]*Claude の認証/m, "doctor を実行できている");
  });

  it("propose: 回答案だけを stdout に出す。知らない AI は使い方を出して失敗", () => {
    const proposals = [{ blockerId: "b1", answer: "最大100", rationale: "既存に合わせる" }];
    const keyed = { q1: { answer: "最大100", rationale: "既存に合わせる" } };
    const claude = fakeClaude(`console.log(${JSON.stringify(JSON.stringify({ is_error: false, structured_output: { proposals: keyed } }))})`);
    const input = JSON.stringify({ issue: { number: 1, title: "t", body: "b" }, blockers: [{ id: "b1", kind: "other", question: "?" }], specText: null });
    const r = snpa(["propose", "claude", "--claude-bin", claude], { input });
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(JSON.parse(r.out), proposals);
    for (const args of [["propose"], ["propose", "codex"]]) {
      const bad = snpa(args);
      assert.equal(bad.code, 1);
      assert.match(bad.err, /usage: snpa propose .*claude/);
      assert.doesNotMatch(bad.err, /copilot/);
    }
  });

  it("使い方に、消した propose copilot は載せない", () => {
    assert.doesNotMatch(snpa(["--help"]).out, /copilot/i);
  });

  it("reply: 停止が無ければその旨を表示する", () => {
    const root = join(tmp(), "runs");
    mkdirSync(root);
    const r = snpa(["reply", root]);
    assert.deepEqual([r.code, r.out], [0, "未解決の停止はありません\n"], r.err);
    assert.match(snpa(["reply"]).err, /snpa reply <runsRoot>/);
  });
});

/*
 * shim 経由の起動は、偽の親プロセスで再現する。NODE_OPTIONS で読み込むこのスクリプトが、本体を読み込む前に
 * 自分を親にして、同じ引数の子を起動する。
 *   SNPA_FAKE_SHIM=node      A の形。親子とも `node <入口> <引数>`
 *   SNPA_FAKE_SHIM=<パス>    B の形。親は `snpa <引数>`（argv0 で作る）、子は `node <パス> <引数>`
 *   SNPA_FAKE_SHIM_ONLY=<名> そのサブコマンドで起動されたプロセスだけを shim にする
 */
const FAKE_SHIM = `
const { isMainThread } = require("node:worker_threads");
const { SNPA_FAKE_SHIM: mode, SNPA_FAKE_SHIM_ONLY: only, ...env } = process.env;
if (isMainThread && mode && (!only || process.argv[2] === only)) {
  const [, first, ...rest] = process.argv;
  const args = mode === "node" ? [first, ...rest] : [mode, require("node:path").basename(first), ...rest];
  const r = require("node:child_process").spawnSync(process.execPath, args, { stdio: "inherit", env });
  process.exit(r.status ?? 1);
}
`;
type Form = "direct" | "A" | "B";
const ENTRY = realpathSync(BIN);
/** 注意が示す、代わりに使うコマンド */
const INSTEAD = `${process.execPath} ${ENTRY} start [-f <path>]`;

function writeFakeShim(dir: string) {
  const path = join(dir, "fake-shim.cjs");
  writeFileSync(path, FAKE_SHIM);
  return path;
}

/** snpa を、直接か、偽の shim 経由で起動する。プロセスグループごと止められるようにする */
function launch(form: Form, args: string[], env: Record<string, string> = {}) {
  const dir = tmp();
  const preload = writeFakeShim(dir);
  // B の子のスクリプトは symlink。注意には、たどった先が出る
  const link = join(dir, "image", "bin", "snpa");
  mkdirSync(join(dir, "image", "bin"), { recursive: true });
  symlinkSync(ENTRY, link);
  const shim: Record<string, string> = form === "direct" ? {} : { NODE_OPTIONS: `--require ${preload}`, SNPA_FAKE_SHIM: form === "A" ? "node" : link };
  const child = spawn(process.execPath, form === "B" ? args : [BIN, ...args], {
    ...(form === "B" ? { argv0: join(dir, "bin", "snpa") } : {}),
    cwd: dir,
    detached: true,
    env: { ...process.env, GITHUB_TOKEN: "dummy-token", ...shim, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (err += d));
  const exited = new Promise<number | null>((r) => child.on("close", r));
  const signal = (sig: NodeJS.Signals) => {
    try {
      process.kill(-child.pid!, sig);
    } catch {
      // もう終わっている
    }
  };
  return { out: () => out, err: () => err, exited, signal };
}
async function finish(p: ReturnType<typeof launch>) {
  const timer = setTimeout(() => p.signal("SIGKILL"), 60_000);
  const code = await p.exited;
  clearTimeout(timer);
  return { code, out: p.out(), err: p.err() };
}

/** 点検がすべて通る設定と、issue の無い GitHub */
async function project(over: Record<string, unknown> = {}) {
  const dir = tmp();
  // runsRoot が無いと、点検の cloneUrl と push は注意になる（親の下で確かめるため）
  mkdirSync(join(dir, "runs"));
  const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const origin = join(dir, "origin.git");
  const work = join(dir, "work");
  git("init", "--bare", "--initial-branch=main", origin);
  git("clone", origin, work);
  git("-C", work, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--allow-empty", "-m", "init");
  git("-C", work, "push", "origin", "HEAD:main");
  let requests = 0;
  const server = createServer((req, res) => {
    requests++;
    const labels = Object.values(Labels.parse({})).map((name) => ({ name }));
    res.setHeader("Content-Type", "application/json").end(JSON.stringify(req.url === "/graphql" ? { data: { repository: { id: "x" } } } : req.url!.includes("/labels") ? labels : []));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const cli = join(dir, "sandbox.mjs");
  writeFileSync(cli, `console.log("OK   偽の doctor");`);
  const path = join(dir, "config.json");
  writeFileSync(path, JSON.stringify({
    repo: { owner: "o", name: "r", cloneUrl: origin, apiBase: `http://127.0.0.1:${(server.address() as AddressInfo).port}` },
    runsRoot: join(dir, "runs"),
    sandbox: { cli: [process.execPath, cli] },
    proposer: { command: [process.execPath, "-e", "", "--"] },
    pollIntervalMs: 100,
    ...over,
  }));
  return { dir, path, requests: () => requests, close: () => server.close() };
}

/** 点検の結果の「注意」の行 */
const notes = (out: string) => out.split("\n").filter((l) => l.startsWith("注意 "));
const assertShimNote = (text: string) => {
  assert.match(text, /SIGTERM/);
  assert.match(text, /残/);
  assert.ok(text.includes(INSTEAD), `代わりのコマンド ${INSTEAD} が無い: ${text}`);
};

describe("shim 経由の起動", { concurrency: true }, () => {
  for (const form of ["A", "B"] as const) {
    it(`start --check: ${form} の形なら、注意を 1 つ足し、終了コードは 0 のまま`, async () => {
      const p = await project();
      try {
        const r = await finish(launch(form, ["start", "--check", p.path]));
        assert.equal(r.code, 0, r.out + r.err);
        assert.equal(notes(r.out).length, 1, r.out);
        assertShimNote(notes(r.out)[0]!);
        assert.doesNotMatch(notes(r.out)[0]!, /sandbox\.cli/, "sandbox.cli の案内は doctor だけ");
        assert.match(r.out, /起動する前提はそろっています（注意 1 件）/);
      } finally {
        p.close();
      }
    });

    it(`start: ${form} の形なら、warn のログを 1 回だけ出して、そのまま常駐する`, async () => {
      const p = await project();
      const run = launch(form, ["start", p.path]);
      try {
        const deadline = Date.now() + 30_000;
        // 何度かポーリングした後も、ログは 1 回だけ
        while (p.requests() < 5) {
          assert.ok(Date.now() < deadline, `ポーリングしない: ${run.out()}${run.err()}`);
          await new Promise((r) => setTimeout(r, 30));
        }
        run.signal("SIGTERM"); // 端末の Ctrl-C と同じく、親子の両方に送る
        await finish(run);
        const logs = run.out().trim().split("\n").map((l) => JSON.parse(l) as { level: string; message: string });
        const warns = logs.filter((l) => l.level === "warn");
        assert.equal(warns.length, 1, run.out() + run.err());
        assertShimNote(JSON.stringify(warns[0]));
        assert.equal(logs[0]!.level, "warn", "常駐を始める前に出す");
        assert.ok(logs.some((l) => /SIGTERM; stopping/.test(l.message)), "本体は動き続けていた");
      } finally {
        run.signal("SIGKILL");
        p.close();
      }
    });

    it(`doctor: ${form} の形なら、Node.js の注意に sandbox.cli の案内も出す`, async () => {
      const r = await finish(launch(form, ["doctor", "--stack", "node-pnpm"]));
      const line = r.out.split("\n").find((l) => l.includes(" Node.js: "))!;
      assert.match(line ?? "", /^注意 /, r.out + r.err);
      assertShimNote(line);
      assert.match(line, /sandbox\.cli/);
      assert.match(line, /省略/);
    });
  }

  it("本物の node から直接起動したときは、start --check、start、doctor のどれも注意を出さない", async () => {
    const p = await project();
    // 常駐中に点検すると、動いている snpa start の注意が出るので、先に点検する
    const check = await finish(launch("direct", ["start", "--check", p.path]));
    assert.equal(check.code, 0, check.out + check.err);
    assert.deepEqual(notes(check.out), []);
    const run = launch("direct", ["start", p.path]);
    try {
      const before = p.requests();
      const deadline = Date.now() + 30_000;
      while (p.requests() < before + 5) {
        assert.ok(Date.now() < deadline, run.out() + run.err());
        await new Promise((r) => setTimeout(r, 30));
      }
      run.signal("SIGTERM");
      const r = await finish(run);
      assert.doesNotMatch(r.out, /"level":"warn"/);
      const doctor = await finish(launch("direct", ["doctor", "--stack", "node-pnpm"]));
      assert.match(doctor.out, /^OK {3}Node\.js: /m, doctor.out + doctor.err);
    } finally {
      run.signal("SIGKILL");
      p.close();
    }
  });

  it("ps が使えなければ、shim 経由でも注意を出さず、点検も起動も止めない", async () => {
    const p = await project();
    // git と sh だけがある PATH
    const bin = tmp();
    for (const c of ["git", "sh"]) symlinkSync(execFileSync("/bin/sh", ["-c", `command -v ${c}`], { encoding: "utf8" }).trim(), join(bin, c));
    const check = await finish(launch("B", ["start", "--check", p.path], { PATH: bin }));
    assert.equal(check.code, 0, check.out + check.err);
    assert.deepEqual(notes(check.out), []);
    const run = launch("B", ["start", p.path], { PATH: bin });
    try {
      const before = p.requests();
      const deadline = Date.now() + 30_000;
      while (p.requests() < before + 5) {
        assert.ok(Date.now() < deadline, run.out() + run.err());
        await new Promise((r) => setTimeout(r, 30));
      }
      run.signal("SIGTERM");
      assert.doesNotMatch((await finish(run)).out, /"level":"warn"/);
    } finally {
      run.signal("SIGKILL");
      p.close();
    }
  });

  it("start --check: sandbox.cli の node だけが shim なら、doctor の注意を表示し、終了コードは 0 のまま", async () => {
    // doctor が通るように、Docker は偽物にする
    const bin = tmp();
    writeFileSync(join(bin, "docker"), `#!/bin/sh\necho "28.0.0 linux/arm64"\n`, { mode: 0o755 });
    const p = await project({ sandbox: { cli: [process.execPath, BIN] }, defaultStack: "node-pnpm" });
    try {
      // start は直接起動し、そこから起動する doctor だけを shim にする
      const r = await finish(launch("direct", ["start", "--check", p.path], {
        NODE_OPTIONS: `--require ${writeFakeShim(p.dir)}`,
        SNPA_FAKE_SHIM: "node",
        SNPA_FAKE_SHIM_ONLY: "doctor",
        PATH: `${bin}:${process.env.PATH}`,
        CLAUDE_CODE_OAUTH_TOKEN: "dummy-oauth-token",
      }));
      assert.equal(r.code, 0, r.out + r.err);
      const line = r.out.split("\n").find((l) => l.includes("注意 Node.js: "));
      assert.ok(line, r.out);
      assertShimNote(line);
      assert.match(line, /sandbox\.cli/);
      assert.match(r.out, /^注意 sandbox\.cli: /m);
      assert.ok(!notes(r.out).some((l) => !l.startsWith("注意 sandbox.cli") && l.includes("SIGTERM")), "start 自身の注意は無い");
    } finally {
      p.close();
    }
  });
});

describe("起動した場所の設定", () => {
  it("tsconfig.json があっても、snpa の動きは変わらない", () => {
    const dir = tmp();
    const sub = join(dir, "a", "b");
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(dir, "other.ts"), "export {};\n");
    const tsconfig = join(dir, "tsconfig.json");
    const other = [join(dir, "other.ts")];
    writeFileSync(tsconfig, JSON.stringify({ compilerOptions: { paths: { "@snpa/*": other, yaml: other, zod: other } } }));
    const { TSX_TSCONFIG_PATH: _, ...env } = process.env;
    const cases: [string, string, NodeJS.ProcessEnv][] = [
      ["同じ場所", dir, env],
      ["上の場所", sub, env],
      ["環境変数で指定", tmpdir(), { ...env, TSX_TSCONFIG_PATH: tsconfig }],
    ];
    for (const [name, cwd, e] of cases) {
      const r = spawnSync(process.execPath, [BIN, "stacks", "list"], { cwd, encoding: "utf8", env: e });
      assert.equal(r.status, 0, `${name}: ${r.stderr}`);
      assert.match(r.stdout, /^node-pnpm\t/m, name);

      // オーケストレーター側のコマンドも、同じ入口で守られる
      const claude = fakeClaude('console.log("1.2.3");');
      const p = spawnSync(process.execPath, [BIN, "propose", "claude", "--check", "--claude-bin", claude], { cwd, encoding: "utf8", env: e, input: "" });
      assert.deepEqual([p.status, p.stdout], [0, "claude 1.2.3\n"], `${name}: ${p.stderr}`);
      const reply = spawnSync(process.execPath, [BIN, "reply", tmp()], { cwd, encoding: "utf8", env: e });
      assert.equal(reply.status, 0, `${name}: ${reply.stderr}`);
    }
  });
});
