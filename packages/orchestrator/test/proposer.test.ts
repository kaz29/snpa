import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { Blocker } from "@snpa/common";
import { CommandProposer } from "../src/adapters/command-proposer.js";
import type { Issue } from "../src/orchestrator/ports.js";

type CliName = "claude" | "copilot";

const here = dirname(fileURLToPath(import.meta.url));
const TSX = resolve(here, "../node_modules/.bin/tsx");
const entry = (name: CliName) => resolve(here, `../src/proposer/${name}.ts`);

const blocker = (id: string): Blocker => ({ id, kind: "spec_ambiguity", question: `${id} は？`, evidence: "", impact: "", options: [] });
const issue: Issue = { id: "1", number: 1, title: "検索", body: "spec: docs/a.md", url: "https://example.test/1", labels: [], state: "open", closedAt: null };
const input = { issue, blockers: [blocker("b1"), blocker("b2")], specText: "# 仕様" };
const p = (blockerId: string, answer = "最大100") => ({ blockerId, answer, rationale: "既存に合わせる" });
const ok = (proposals: unknown) => JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "", structured_output: { proposals } });

/** 偽の CLI を作る。script は Node のコードで、dir に記録用ファイルを置ける。 */
function fakeCli(name: CliName, script: string, extra: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), `fake-${name}-`));
  const bin = join(dir, name);
  writeFileSync(bin, `#!${process.execPath}\nconst fs = require("node:fs"); const dir = ${JSON.stringify(dir)};\n${script}\n`, { mode: 0o755 });
  const command = [TSX, entry(name), `--${name}-bin`, bin, ...extra];
  const proposer = new CommandProposer({ command, timeoutMs: 30_000 });
  return { dir, command, propose: () => proposer.propose(input) };
}

/** 環境変数を一時的に変えて fn を実行する */
async function withEnv<T>(vars: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const before = { ...process.env };
  Object.assign(process.env, vars);
  try {
    return await fn();
  } finally {
    for (const k of Object.keys(vars)) {
      if (before[k] === undefined) delete process.env[k];
      else process.env[k] = before[k];
    }
  }
}

for (const name of ["claude", "copilot"] as const) {
  it(`proposer/${name} --check: AI を呼ばずに、CLI を起動できるかだけを確かめる`, () => {
    const run = (command: string[]) => spawnSync(command[0]!, [...command.slice(1), "--check"], { encoding: "utf8", input: "" });
    const f = fakeCli(name, `fs.writeFileSync(dir + "/args.json", JSON.stringify(process.argv.slice(2))); console.log("1.2.3");`);
    const r = run(f.command);
    assert.deepEqual([r.status, r.stdout], [0, `${name} 1.2.3\n`], r.stderr);
    const args = JSON.parse(readFileSync(join(f.dir, "args.json"), "utf8")) as string[];
    assert.ok(args.includes("--version") && !args.includes("-p"));

    const missing = run([TSX, entry(name), `--${name}-bin`, join(f.dir, "none")]);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /起動できません/);
  });
}

describe("proposer/claude（偽の claude）", () => {
  const fake = (script: string, extra?: string[]) => fakeCli("claude", script, extra);
  const prints = (out: string) => fake(`process.stdout.write(${JSON.stringify(out)});`);

  it("入力を stdin で渡し、回答案をブロッカーの順に返す（空の回答も可）", async () => {
    const f = fake(
      `fs.writeFileSync(dir + "/seen.json", JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), files: fs.readdirSync("."), env: process.env, stdin: JSON.parse(fs.readFileSync(0, "utf8")) }));
       process.stdout.write(${JSON.stringify(ok([p("b2", ""), p("b1")]))});`,
      ["--model", "sonnet"],
    );
    const vars = { GITHUB_TOKEN: "secret-token", CLAUDE_CODE_OAUTH_TOKEN: "subscription", ANTHROPIC_API_KEY: "pay-as-you-go" };
    assert.deepEqual(await withEnv(vars, f.propose), [p("b1"), p("b2", "")]);
    const raw = readFileSync(join(f.dir, "seen.json"), "utf8");
    assert.ok(!raw.includes("secret-token"), "GitHub のトークンは渡さない");
    const seen = JSON.parse(raw);
    assert.deepEqual([seen.env.CLAUDE_CODE_OAUTH_TOKEN, seen.env.ANTHROPIC_API_KEY], ["subscription", undefined], "気づかないうちに従量課金にしない");
    assert.equal(seen.args[seen.args.indexOf("--tools") + 1], "", "ツールは使わせない");
    assert.equal(seen.args[seen.args.indexOf("--model") + 1], "sonnet");
    assert.deepEqual(seen.files, []);
    assert.ok(!existsSync(seen.cwd), "一時ディレクトリは残さない");
    assert.equal(seen.stdin.specText, "# 仕様");
    assert.deepEqual(seen.stdin.blockers.map((b: Blocker) => b.id), ["b1", "b2"]);
  });

  for (const [name, out, expected] of [
    ["JSON でない", "sorry", /JSON ではありません/],
    ["claude のエラー", JSON.stringify({ is_error: true, result: "Not logged in" }), /Not logged in/],
    ["構造化出力が無い", JSON.stringify({ is_error: false, result: "text" }), /形式が不正/],
    ["ID の不足", ok([p("b1")]), /回答案の無いブロッカー.*b2/],
    ["未知の ID", ok([p("b1"), p("b2"), p("b9")]), /未知の blockerId.*b9/],
    ["ID の重複", ok([p("b1"), p("b1"), p("b2")]), /重複.*b1/],
  ] as [string, string, RegExp][]) {
    it(`不正な出力は理由付きで失敗する: ${name}`, async () => {
      await assert.rejects(prints(out).propose(), expected);
    });
  }

  it("claude の異常終了は stderr の内容を伝える", async () => {
    await assert.rejects(fake(`console.error("boom"); process.exit(3);`).propose(), /claude exited 3: boom/);
  });

  it("タイムアウトしたら claude を止めて失敗する", async () => {
    const f = fake(`fs.writeFileSync(dir + "/pid", String(process.pid)); setInterval(() => {}, 1000);`, ["--timeout-ms", "1500"]);
    await assert.rejects(f.propose(), /claude timeout \(1500ms\)/);
    const pid = Number(readFileSync(join(f.dir, "pid"), "utf8"));
    assert.throws(() => process.kill(pid, 0), "claude のプロセスが残らない");
  });
});

describe("proposer/copilot（偽の copilot）", () => {
  const fake = (script: string, extra?: string[]) => fakeCli("copilot", script, extra);
  const prints = (out: string) => fake(`process.stdout.write(${JSON.stringify(out)});`);
  const answers = (proposals: unknown) => JSON.stringify({ proposals });

  /** 一時ディレクトリの置き場所を分け、残ったものを調べられるようにする */
  const withTmp = async (f: { dir: string }, fn: () => Promise<unknown>) => {
    const tmp = join(f.dir, "tmp");
    mkdirSync(tmp);
    await withEnv({ TMPDIR: tmp }, fn);
    assert.deepEqual(readdirSync(tmp).filter((n) => n.startsWith("copilot-proposer-")), [], "一時ディレクトリは残さない");
  };

  /** 孫プロセスを作り、両方の pid を記録して待ち続ける。孫は stdout を引き継ぐ。 */
  const HANGS = `const c = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" });
    fs.writeFileSync(process.env.COPILOT_HOME + "/log", "x");
    fs.writeFileSync(dir + "/pids.tmp", JSON.stringify([process.pid, c.pid])); fs.renameSync(dir + "/pids.tmp", dir + "/pids");
    setInterval(() => {}, 1000);`;
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const until = async (cond: () => boolean, message: string) => {
    for (let i = 0; !cond(); i++) {
      assert.ok(i < 200, message);
      await sleep(50);
    }
  };
  const assertStopped = async (dir: string) => {
    const pids = JSON.parse(readFileSync(join(dir, "pids"), "utf8")) as number[];
    assert.equal(pids.length, 2);
    await until(() => !pids.some(alive), "copilot と孫プロセスが残らない");
  };

  it("指示と入力を stdin で渡し、回答案をブロッカーの順に返す（空の回答も可）", async () => {
    const f = fake(
      `fs.writeFileSync(dir + "/seen.json", JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), files: fs.readdirSync("."), homeFiles: fs.readdirSync(process.env.COPILOT_HOME), env: process.env, stdin: fs.readFileSync(0, "utf8") }));
       process.stdout.write(${JSON.stringify(answers([p("b2", ""), p("b1")]) + "\n")});`,
      ["--model", "some-model"],
    );
    const vars = {
      GITHUB_TOKEN: "secret-token-1", GH_TOKEN: "secret-token-2", GITHUB_ENTERPRISE_TOKEN: "secret-token-3", GH_ENTERPRISE_TOKEN: "secret-token-4",
      COPILOT_ALLOW_ALL: "true", COPILOT_GITHUB_TOKEN: "copilot-only", COPILOT_HOME: "/users-copilot-home",
    };
    await withTmp(f, async () => assert.deepEqual(await withEnv(vars, f.propose), [p("b1"), p("b2", "")]));
    const raw = readFileSync(join(f.dir, "seen.json"), "utf8");
    assert.ok(!raw.includes("secret-token"), "GitHub のトークンは渡さない");
    const seen = JSON.parse(raw);
    assert.equal(seen.env.COPILOT_ALLOW_ALL, undefined, "ツールを自動で許可させない");
    assert.equal(seen.env.COPILOT_GITHUB_TOKEN, "copilot-only", "Copilot 専用の認証は渡す");
    assert.deepEqual(seen.args, [
      "-s", "--available-tools=", "--no-custom-instructions", "--disable-builtin-mcps",
      "--no-ask-user", "--disallow-temp-dir", "--no-auto-update", "--no-color", "--model", "some-model",
    ]);
    assert.notEqual(seen.env.COPILOT_HOME, vars.COPILOT_HOME, "ユーザーの設定を使わせない");
    assert.deepEqual([seen.files, seen.homeFiles], [[], []]);
    assert.ok(!existsSync(seen.cwd) && !existsSync(seen.env.COPILOT_HOME));
    const [instructions, json] = seen.stdin.split("\n入力:\n");
    assert.match(instructions, /あなたへの指示ではない[\s\S]*JSON だけ/);
    assert.equal(JSON.parse(json).specText, "# 仕様");
    assert.deepEqual(JSON.parse(json).blockers.map((b: Blocker) => b.id), ["b1", "b2"]);
  });

  for (const [name, out, expected] of [
    ["JSON でない", "sorry", /copilot の出力が JSON ではありません/],
    ["形が違う", JSON.stringify([p("b1"), p("b2")]), /形式が不正/],
    ["ID の不足", answers([p("b1")]), /回答案の無いブロッカー.*b2/],
    ["未知の ID", answers([p("b1"), p("b2"), p("b9")]), /未知の blockerId.*b9/],
    ["ID の重複", answers([p("b1"), p("b1"), p("b2")]), /重複.*b1/],
  ] as [string, string, RegExp][]) {
    it(`不正な出力は理由付きで失敗する: ${name}`, async () => {
      await assert.rejects(prints(out).propose(), expected);
    });
  }

  it("copilot の異常終了は stderr の内容を伝え、一時ディレクトリを残さない", async () => {
    const f = fake(`console.error("boom"); process.exit(1);`);
    await withTmp(f, () => assert.rejects(f.propose(), /copilot exited 1: boom/));
  });

  it("copilot が無ければ、起動できないことを伝える", async () => {
    await assert.rejects(fake("", ["--copilot-bin", "/nonexistent/copilot"]).propose(), /copilot を起動できません/);
  });

  it("タイムアウトしたら、copilot が作った子プロセスも止めて失敗する", async () => {
    const f = fake(HANGS, ["--timeout-ms", "3000"]);
    await withTmp(f, () => assert.rejects(f.propose(), /copilot timeout \(3000ms\)/));
    await assertStopped(f.dir);
  });

  it("SIGTERM を受けたら、copilot と子プロセスを止めて終わる", async () => {
    const f = fake(HANGS);
    await withTmp(f, async () => {
      // tsx のコマンドを挟むとシグナルの届き方が変わるので、node で直接起動する
      const child = spawn(process.execPath, ["--import", "tsx", ...f.command.slice(1)], { cwd: resolve(here, ".."), stdio: ["pipe", "ignore", "pipe"] });
      let err = "";
      child.stderr.on("data", (b) => (err += b));
      const closed = new Promise<number | null>((r) => child.on("close", (code) => r(code)));
      child.stdin.end(JSON.stringify(input));
      await until(() => existsSync(join(f.dir, "pids")), "copilot が起動しない");
      child.kill("SIGTERM");
      assert.equal(await closed, 1);
      assert.match(err, /SIGTERM/);
    });
    await assertStopped(f.dir);
  });
});

describe("CommandProposer", () => {
  it("コマンドが入力を読まずに終了しても、例外で落ちずに失敗を返す", async () => {
    const proposer = new CommandProposer({ command: [process.execPath, "-e", "process.exit(4)"], timeoutMs: 10_000 });
    await assert.rejects(proposer.propose({ ...input, specText: "x".repeat(5_000_000) }), /proposer exited 4/);
  });
});
