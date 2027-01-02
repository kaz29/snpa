import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { RunRequest, parseEventsJsonl, readStatus, type Blocker } from "@snpa/common";
import { RunFailure, type Flow } from "../src/flow.js";
import { createRedactor } from "../src/redact.js";
import { executeRun, type RunOptions } from "../src/run.js";

const here = dirname(fileURLToPath(import.meta.url));
const BIN = resolve(here, "../bin/snpa.mjs");
const HANGING = resolve(here, "hanging-cli.ts");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function setup(over: Record<string, unknown> = {}) {
  const root = mkdtempSync(join(tmpdir(), "sandbox-"));
  const workdir = join(root, "work");
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: workdir, encoding: "utf8" }).trim();
  execFileSync("git", ["init", "-q", "-b", "ai/issue-1", workdir]);
  git("commit", "-q", "--allow-empty", "-m", "init");
  const req = RunRequest.parse({
    schemaVersion: 1, runId: "issue-1", issue: { id: "1", title: "t" }, specPath: "spec.md", stack: "node", maxLoops: 3,
    outputDir: join(root, "out"), workdir, git: { branch: "ai/issue-1", baseSha: git("rev-parse", "HEAD") }, ...over,
  });
  const requestPath = join(root, "request.json");
  writeFileSync(requestPath, JSON.stringify(req));
  return {
    req, requestPath, workdir, git,
    run: (flow: Flow, opts: Partial<RunOptions> = {}) => executeRun(req, { flow, ...opts }),
    status: () => readStatus(req.outputDir)!,
    events: () => {
      const r = parseEventsJsonl(readFileSync(join(req.outputDir, "events.jsonl"), "utf8"));
      assert.deepEqual(r.errors, []);
      return r.events;
    },
  };
}
const blocker: Blocker = { id: "b1", kind: "spec_ambiguity", question: "上限は?", evidence: "", impact: "", options: [] };

function start(cmd: string, args: string[], cwd: string, env: Record<string, string> = {}) {
  const child = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  const done = new Promise<{ code: number | null; signal: string | null; output: string }>((r) =>
    child.on("close", (code, signal) => r({ code, signal, output })),
  );
  return { child, done };
}

describe("executeRun", () => {
  it("成功: フェーズと更新を記録し、0 で終わる", async () => {
    const s = setup({ loopStart: 2 });
    let during: ReturnType<typeof s.status> | undefined;
    const code = await s.run(async (ctx) => {
      await ctx.phase("prod_impl", async () => {
        during = s.status();
        s.git("commit", "-q", "--allow-empty", "-m", "impl");
      });
      ctx.update({ lastReview: { verdict: "approve", openFindings: 0, summary: "ok" } });
      return { state: "succeeded" };
    });
    assert.equal(code, 0);
    assert.equal(during!.state, "running");
    assert.equal(during!.phase, "prod_impl");
    assert.equal(during!.loop.current, 2, "loopStart から始める");
    const st = s.status();
    assert.deepEqual([st.state, st.exitCode, st.lastReview?.verdict], ["succeeded", 0, "approve"]);
    assert.equal(st.headSha, s.git("rev-parse", "HEAD"), "終了時の HEAD を記録する");
    assert.ok(st.finishedAt);
    assert.deepEqual(s.events().map((e) => e.type), ["run_started", "phase_started", "phase_finished", "run_finished"]);
  });

  const cases: [string, Flow, number, string, object][] = [
    ["blocked", async () => ({ state: "blocked", blockers: [blocker] }), 40, "blocked", { blockers: [blocker], error: null }],
    ["loop_exceeded", async () => ({ state: "loop_exceeded" }), 20, "loop_exceeded", { error: null }],
    ["再試行できる失敗", async () => { throw new RunFailure("X", "m", true); }, 10, "failed", { error: { code: "X", message: "m", retryable: true } }],
    ["再試行できない失敗", async () => { throw new RunFailure("X", "m", false); }, 30, "failed", { error: { code: "X", message: "m", retryable: false } }],
    ["想定外の例外", async () => { throw new Error("boom"); }, 10, "failed", { error: { code: "INTERNAL_ERROR", message: "boom", retryable: true } }],
    ["blockers が空", async () => ({ state: "blocked", blockers: [] }), 30, "failed", { blockers: [] }],
  ];
  for (const [name, flow, exit, state, expected] of cases) {
    it(`${name}: 終了コードと status を揃える`, async () => {
      const s = setup();
      assert.equal(await s.run(flow), exit);
      const st = s.status();
      assert.deepEqual([st.state, st.exitCode], [state, exit]);
      assert.partialDeepStrictEqual(st, expected);
      const last = s.events().at(-1)!;
      assert.partialDeepStrictEqual(last, { type: "run_finished", state, exitCode: exit });
      assert.equal(s.events().some((e) => e.type === "error"), state === "failed");
      assert.equal(s.events().some((e) => e.type === "blocked"), state === "blocked");
    });
  }

  it("失敗したフェーズは ok: false で閉じる", async () => {
    const s = setup();
    await s.run((ctx) => ctx.phase("review", async () => { throw new Error("x"); }));
    assert.partialDeepStrictEqual(s.events().find((e) => e.type === "phase_finished"), { phase: "review", ok: false });
  });

  it("作業ブランチが違うときや git でないときは、フローを始めない", async () => {
    let called = false;
    const flow: Flow = async () => { called = true; return { state: "succeeded" }; };
    const wrong = setup({ git: { branch: "ai/issue-2", baseSha: "a1b2c3d" } });
    assert.equal(await wrong.run(flow), 30);
    assert.equal(wrong.status().error!.code, "BRANCH_MISMATCH");
    const none = setup({ workdir: mkdtempSync(join(tmpdir(), "nogit-")) });
    assert.equal(await none.run(flow), 30);
    assert.equal(none.status().error!.code, "WORKDIR_INVALID");
    assert.equal(called, false);
  });

  it("heartbeatAt だけを定期的に更新する", async () => {
    const s = setup();
    const seen: { h: string; u: string }[] = [];
    await s.run(async () => {
      for (let i = 0; i < 2; i++) {
        seen.push({ h: s.status().heartbeatAt, u: s.status().updatedAt });
        await sleep(80);
      }
      seen.push({ h: s.status().heartbeatAt, u: s.status().updatedAt });
      return { state: "succeeded" };
    }, { heartbeatMs: 20 });
    assert.ok(seen[0]!.h < seen[1]!.h && seen[1]!.h < seen[2]!.h);
    assert.equal(seen[0]!.u, seen[2]!.u);
  });

  it("2 回目の実行でも seq が続く", async () => {
    const s = setup();
    await s.run(async () => ({ state: "loop_exceeded" }));
    await s.run(async () => ({ state: "succeeded" }));
    assert.deepEqual(s.events().map((e) => e.seq), [0, 1, 2, 3]);
  });

  it("中断後に後始末が終わらなければ打ち切り、遅れた更新で上書きさせない", async () => {
    const s = setup();
    const ac = new AbortController();
    let late: Promise<void> | undefined;
    const code = await s.run((ctx) => new Promise(() => {
      late = sleep(150).then(() => {
        ctx.update({ headSha: "abcdef1" });
        ctx.emit({ type: "log", level: "info", message: "late" });
      });
      ac.abort();
    }), { signal: ac.signal, cancelGraceMs: 30 });
    assert.equal(code, 130);
    const before = s.status();
    await late;
    assert.deepEqual(s.status(), before);
    assert.equal(s.events().at(-1)!.type, "run_finished");
  });

  it("秘密情報を status と events に出さない", async () => {
    const s = setup();
    const token = "very-secret-value-123";
    await s.run(async (ctx) => {
      ctx.emit({ type: "log", level: "info", message: `clone https://user:pw1234@example.com/r.git with ${token}` });
      throw new RunFailure("X", `push failed: ${token} ghp_${"a".repeat(36)}`, false);
    }, { redact: createRedactor({ GITHUB_TOKEN: token }) });
    const raw = ["status.json", "events.jsonl"].map((f) => readFileSync(join(s.req.outputDir, f), "utf8")).join("\n");
    assert.doesNotMatch(raw, /very-secret|ghp_|pw1234/);
    assert.equal(s.status().error!.message, "push failed: *** ***");
  });
});

describe("createRedactor", () => {
  it("短い値と、名前が秘密情報でない変数は伏せない", () => {
    const r = createRedactor({ API_KEY: "abc", HOME: "/Users/someone", MY_SECRET: "long-enough", SUB_TOKEN: "long-enough-and-more" });
    assert.deepEqual(r({ a: ["abc /Users/someone", "x long-enough y"], b: "long-enough-and-more", n: 1, z: null }), {
      a: ["abc /Users/someone", "x *** y"], b: "***", n: 1, z: null,
    });
  });
});

describe("snpa CLI（実プロセス）", () => {
  it("対象リポジトリから起動でき、スタックが無ければ再試行しない失敗で終わる", async () => {
    const s = setup({ stack: "no-such-stack" });
    const { code, output } = await start(process.execPath, [BIN, "run", "--request", s.requestPath], s.workdir).done;
    assert.equal(code, 30, output);
    assert.deepEqual([s.status().state, s.status().error!.code], ["failed", "STACK_INVALID"]);
  });

  it("request が不正なら理由を表示し、何も書かずに 30 で終わる", async () => {
    const s = setup();
    writeFileSync(s.requestPath, JSON.stringify({ ...s.req, maxLoops: 0 }));
    const bad = await start(process.execPath, [BIN, "run", "--request", s.requestPath], s.workdir).done;
    assert.equal(bad.code, 30);
    assert.match(bad.output, /maxLoops/);
    assert.equal(existsSync(s.req.outputDir), false);
    const usage = await start(process.execPath, [BIN, "run"], s.workdir).done;
    assert.equal(usage.code, 30);
    assert.match(usage.output, /usage:/);
  });

  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    for (const hang of [false, true]) {
      it(`${sig}: ${hang ? "後始末が終わらなくても" : "後始末を待って"} cancelled を書き、130 で終わる`, async () => {
        const s = setup();
        const p = start(process.execPath, ["--import", "tsx", HANGING, "run", "--request", s.requestPath], here, hang ? { HANG: "1" } : {});
        for (let i = 0; i < 200 && readStatus(s.req.outputDir)?.phase !== "test_impl"; i++) await sleep(50);
        p.child.kill(sig);
        const { code, output } = await p.done;
        assert.equal(code, 130, output);
        assert.deepEqual([s.status().state, s.status().exitCode, s.status().error], ["cancelled", 130, null]);
        assert.equal(s.events().some((e) => e.type === "log"), !hang, "後始末中のイベントは残る");
        assert.equal(s.events().at(-1)!.type, "run_finished");
      });
    }
  }

  it("端末が閉じて出力先が無くなっても、SIGHUP で後始末を終えてから 130 で終わる", async () => {
    const s = setup();
    const p = start(process.execPath, ["--import", "tsx", HANGING, "run", "--request", s.requestPath], here);
    for (let i = 0; i < 200 && readStatus(s.req.outputDir)?.phase !== "test_impl"; i++) await sleep(50);
    p.child.stdout.destroy(); // 閉じた端末には書けない
    p.child.stderr.destroy();
    p.child.kill("SIGHUP");
    p.child.kill("SIGHUP"); // 2 回届いても、後始末は打ち切らない
    const { code } = await p.done;
    assert.equal(code, 130);
    assert.equal(s.status().state, "cancelled");
    assert.ok(s.events().some((e) => e.type === "log"), "後始末を待っている");
  });

  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    it(`後始末が終わってからプロセスが終わるまでの間に ${sig} が届いても、130 で終わる`, async () => {
      const s = setup();
      const p = start(process.execPath, ["--import", "tsx", HANGING, "run", "--request", s.requestPath], here, { LATE_SIGNAL: sig });
      for (let i = 0; i < 200 && readStatus(s.req.outputDir)?.phase !== "test_impl"; i++) await sleep(50);
      p.child.kill(sig);
      const { code, output } = await p.done;
      assert.equal(code, 130, output);
      assert.equal(s.status().state, "cancelled");
    });
  }

  it("SIGHUP が何回届いても、出力の error のリスナーは 1 回だけ足す", async () => {
    const s = setup();
    const dir = dirname(s.requestPath);
    const log = join(dir, "listeners");
    const release = join(dir, "release");
    const counter = new URL("count-listeners.mjs", import.meta.url).href;
    const p = start(process.execPath, ["--import", "tsx", "--import", counter, HANGING, "run", "--request", s.requestPath], here, { LISTENER_LOG: log, CLEANUP_UNTIL: release });
    for (let i = 0; i < 200 && readStatus(s.req.outputDir)?.phase !== "test_impl"; i++) await sleep(50);
    const lines = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
    try {
      for (let n = 1; n <= 15; n++) {
        p.child.kill("SIGHUP");
        for (let i = 0; i < 500 && lines().length < n; i++) await sleep(20);
        assert.equal(lines().length, n);
      }
    } finally {
      writeFileSync(release, "");
    }
    const { code, output } = await p.done;
    assert.equal(code, 130, output);
    assert.deepEqual(lines(), Array(15).fill(lines()[0]));
    assert.doesNotMatch(output, /MaxListenersExceededWarning/);
  });

  it("直接動かしている端末を閉じても、固まらずに、後始末を終えて cancelled を書く", async () => {
    const s = setup();
    const argv = [process.execPath, "--import", "tsx", HANGING, "run", "--request", s.requestPath];
    // シェルを挟まない（`ssh -t host snpa run` などと同じ）。BSD と util-linux で引数が違う
    const [cmd, ...args] = process.platform === "linux"
      ? ["script", "-qc", `exec ${argv.map((a) => `'${a.replaceAll("'", "'\\''")}'`).join(" ")}`, "/dev/null"]
      : ["script", "-q", "/dev/null", ...argv];
    const pidFile = join(dirname(s.requestPath), "pid");
    const p = start(cmd!, args, here, { PID_FILE: pidFile });
    for (let i = 0; i < 200 && readStatus(s.req.outputDir)?.phase !== "test_impl"; i++) await sleep(50);
    p.child.kill("SIGKILL"); // 端末が閉じ、CLI に SIGHUP が届く
    for (let i = 0; i < 200 && s.status().state === "running"; i++) await sleep(50);
    if (s.status().state === "running") process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL"); // 固まったものを残さない
    assert.equal(s.status().state, "cancelled");
    assert.ok(s.events().some((e) => e.type === "log"), "後始末を待っている");
  });
});

describe("起動した場所の設定", () => {
  it("tsconfig.json があっても、CLI の動きは変わらない", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sandbox-cwd-"));
    writeFileSync(join(dir, "other.ts"), "export {};\n");
    const other = [join(dir, "other.ts")];
    writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: { paths: { "@snpa/*": other, yaml: other, zod: other } } }));
    const r = await start(process.execPath, [BIN, "stacks", "list"], dir).done;
    assert.equal(r.code, 0, r.output);
    assert.match(r.output, /^node-pnpm\t/m);
  });
});
