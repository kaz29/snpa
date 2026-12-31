import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { Blocker } from "@snpa/common";
import { CommandProposer } from "../src/adapters/command-proposer.js";
import type { Issue } from "../src/orchestrator/ports.js";
import { SNPA } from "./helpers.js";

type CliName = "claude" | "copilot";

const propose = (name: CliName) => [process.execPath, SNPA, "propose", name];

const blocker = (id: string): Blocker => ({ id, kind: "spec_ambiguity", question: `${id} は？`, evidence: "", impact: "", options: [] });
const issue: Issue = { id: "1", number: 1, title: "検索", body: "spec: docs/a.md", url: "https://example.test/1", labels: [], state: "open", closedAt: null };
const input = { issue, blockers: [blocker("b1"), blocker("b2")], specText: "# 仕様" };
const p = (blockerId: string, answer = "最大100") => ({ blockerId, answer, rationale: "既存に合わせる" });
const INPUT_IDS = input.blockers.map((b) => b.id);
/** AI が返す形。質問の順に振った q1、q2… をキーにしたオブジェクト。ids（入力の質問の ID）に無いものは、そのままキーにする */
const keyed = (ps: ReturnType<typeof p>[], ids = INPUT_IDS) =>
  Object.fromEntries(ps.map(({ blockerId, ...rest }) => [ids.includes(blockerId) ? `q${ids.indexOf(blockerId) + 1}` : blockerId, rest]));
const claudeResult = (structured: unknown) => JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "", structured_output: structured });
const ok = (ps: ReturnType<typeof p>[], ids?: string[]) => claudeResult({ proposals: keyed(ps, ids) });
const answers = (ps: ReturnType<typeof p>[], ids?: string[]) => JSON.stringify({ proposals: keyed(ps, ids) });

/** 偽の CLI を作る。script は Node のコードで、dir に記録用ファイルを置ける。 */
function fakeCli(name: CliName, script: string, extra: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), `fake-${name}-`));
  const bin = join(dir, name);
  writeFileSync(bin, `#!${process.execPath}\nconst fs = require("node:fs"); const dir = ${JSON.stringify(dir)};\n${script}\n`, { mode: 0o755 });
  const command = [...propose(name), `--${name}-bin`, bin, ...extra];
  const proposer = new CommandProposer({ command, timeoutMs: 30_000 });
  return { dir, command, propose: () => proposer.propose(input) };
}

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

    const missing = run([...propose(name), `--${name}-bin`, join(f.dir, "none")]);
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
    assert.match(seen.args[seen.args.indexOf("--system-prompt") + 1], /key をそのままキー/, "質問の key をキーにすることを指示する");
    assert.equal(seen.stdin.specText, "# 仕様");
    assert.deepEqual(seen.stdin.blockers.map((b: Blocker & { key: string }) => [b.key, b.id]), [["q1", "b1"], ["q2", "b2"]]);
  });

  it("GitHub の認証情報は、Copilot 用のものも、同じ値の別の変数も渡さない。短い値の変数は残す", async () => {
    const f = fake(`fs.writeFileSync(dir + "/env.json", JSON.stringify(process.env)); process.stdout.write(${JSON.stringify(ok([p("b1"), p("b2")]))});`);
    const vars = {
      GITHUB_TOKEN: "secret-token-1", MY_NPM_ALIAS: "secret-token-1", MY_GIT_PAT: "secret-token-1\n",
      COPILOT_GITHUB_TOKEN: "secret-token-2", MY_COPILOT_ALIAS: "secret-token-2", GH_TOKEN: "1", SNPA_TEST_SHORT: "1",
    };
    await withEnv(vars, f.propose);
    const raw = readFileSync(join(f.dir, "env.json"), "utf8");
    assert.ok(!raw.includes("secret-token"), "どの名前でも渡さない");
    assert.equal(JSON.parse(raw).SNPA_TEST_SHORT, "1");
  });

  for (const [name, out, expected] of [
    ["JSON でない", "sorry", /JSON ではありません/],
    ["claude のエラー", JSON.stringify({ is_error: true, result: "Not logged in" }), /Not logged in/],
    ["構造化出力が無い", JSON.stringify({ is_error: false, result: "text" }), /形式が不正/],
    ["ID の不足", ok([p("b1")]), /回答案の無いブロッカー.*b2/],
    ["未知の ID", ok([p("b1"), p("b2"), p("b9")]), /未知のキー.*b9/],
    ["以前の配列の形", claudeResult({ proposals: [p("b1"), p("b2")] }), /形式が不正/],
    ["answer が無い", claudeResult({ proposals: { ...keyed([p("b1")]), q2: { rationale: "r" } } }), /形式が不正/],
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
    // 強制終了の直後は、OS が片付けるまで PID が見えることがある
    await until(() => !alive(pid), "claude のプロセスが残らない");
  });
});

describe("proposer/copilot（偽の copilot）", () => {
  const fake = (script: string, extra?: string[]) => fakeCli("copilot", script, extra);
  const prints = (out: string) => fake(`process.stdout.write(${JSON.stringify(out)});`);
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
  const assertStopped = async (dir: string) => {
    const pids = JSON.parse(readFileSync(join(dir, "pids"), "utf8")) as number[];
    assert.equal(pids.length, 2);
    await until(() => !pids.some(alive), "copilot と孫プロセスが残らない");
  };

  it("GitHub の認証情報と同じ値の別の変数は渡さない。COPILOT_GITHUB_TOKEN だけは、同じ値でも渡す", async () => {
    const f = fake(`fs.writeFileSync(dir + "/env.json", JSON.stringify(process.env)); process.stdout.write(${JSON.stringify(answers([p("b1"), p("b2")]))});`);
    await withEnv({ GITHUB_TOKEN: "secret-token", COPILOT_GITHUB_TOKEN: "secret-token", MY_NPM_ALIAS: "secret-token", MY_GIT_PAT: "secret-token\n" }, f.propose);
    const env = JSON.parse(readFileSync(join(f.dir, "env.json"), "utf8")) as Record<string, string>;
    assert.deepEqual(Object.keys(env).filter((k) => env[k]!.includes("secret-token")), ["COPILOT_GITHUB_TOKEN"]);
  });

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
    assert.match(instructions, /\{"proposals":\s*\{"<blockers の key>"/, "質問の key をキーにした形を指示する");
    assert.doesNotMatch(instructions, /"proposals":\s*\[|"blockerId"/, "以前の配列の形は指示しない");
    assert.equal(JSON.parse(json).specText, "# 仕様");
    assert.deepEqual(JSON.parse(json).blockers.map((b: Blocker & { key: string }) => [b.key, b.id]), [["q1", "b1"], ["q2", "b2"]]);
  });

  for (const [name, out, expected] of [
    ["JSON でない", "sorry", /copilot の出力が JSON ではありません/],
    ["形が違う", JSON.stringify([p("b1"), p("b2")]), /形式が不正/],
    ["ID の不足", answers([p("b1")]), /回答案の無いブロッカー.*b2/],
    ["未知の ID", answers([p("b1"), p("b2"), p("b9")]), /未知のキー.*b9/],
    ["以前の配列の形", JSON.stringify({ proposals: [p("b1"), p("b2")] }), /形式が不正/],
    ["proposals が null", JSON.stringify({ proposals: null }), /形式が不正/],
    ["answer が文字列でない", JSON.stringify({ proposals: { ...keyed([p("b1")]), q2: { answer: 1, rationale: "r" } } }), /形式が不正/],
    ["回答案が 0 件", answers([]), /回答案の無いブロッカー.*b1/],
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
      const child = spawn(f.command[0]!, f.command.slice(1), { stdio: ["pipe", "ignore", "pipe"] });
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

/** 偽の CLI の 1 回分の動き。sleepMs の後に出力して終わる。hang なら終わらない */
interface Step {
  out?: string;
  err?: string;
  exit?: number;
  sleepMs?: number;
  hang?: boolean;
}

/** 呼ばれるたびに steps を順に使う偽の CLI。steps より多く呼ばれたら、最後の動きを繰り返す */
function sequenceCli(name: CliName, steps: Step[], extra?: string[]) {
  const f = fakeCli(
    name,
    `const log = dir + "/calls.jsonl";
     const n = fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\\n").length - 1 : 0;
     fs.appendFileSync(log, JSON.stringify({ at: Date.now(), pid: process.pid, args: process.argv.slice(2), stdin: fs.readFileSync(0, "utf8") }) + "\\n");
     const steps = ${JSON.stringify(steps)};
     const step = steps[Math.min(n, steps.length - 1)];
     if (step.hang) setInterval(() => {}, 1000);
     else setTimeout(() => {
       process.stdout.write(step.out ?? "");
       process.stderr.write(step.err ?? "");
       process.exitCode = step.exit ?? 0;
     }, step.sleepMs ?? 0);`,
    extra,
  );
  const calls = () =>
    existsSync(join(f.dir, "calls.jsonl"))
      ? readFileSync(join(f.dir, "calls.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { at: number; pid: number; args: string[]; stdin: string })
      : [];
  return { ...f, calls };
}

/** stderr も調べられるように、CommandProposer を通さずに動かす */
function runDirect(command: string[], stdin: unknown = input) {
  return spawnSync(command[0]!, command.slice(1), { encoding: "utf8", input: JSON.stringify(stdin), timeout: 30_000 });
}

const RETRY = /作り直/;
const expected = [p("b1"), p("b2")];

for (const name of ["claude", "copilot"] as const) {
  describe(`proposer/${name} の作り直し`, () => {
    const wrap = name === "claude" ? ok : answers;
    const shaped = (v: unknown) => (name === "claude" ? claudeResult(v) : JSON.stringify(v));
    const good: Step = { out: wrap(expected) };
    const invalid: [string, string, RegExp][] = [
      ["JSON でない", "sorry", /JSON ではありません/],
      ["形が違う", shaped({ proposals: [p("b1"), p("b2")] }), /形式が不正/],
      ["ID の不足", wrap([p("b1")]), /回答案の無いブロッカー.*b2/],
      ["未知の ID", wrap([p("b1"), p("b2"), p("b9")]), /未知のキー.*b9/],
    ];

    for (const [title, out, reason] of invalid) {
      it(`1 回目が不正（${title}）で 2 回目が正しければ回答案ができ、作り直した理由を stderr に出す`, () => {
        const f = sequenceCli(name, [{ out }, good]);
        const r = runDirect(f.command);
        assert.equal(r.status, 0, r.stderr);
        assert.deepEqual(JSON.parse(r.stdout), expected, "stdout には回答案の配列だけを出す");
        assert.match(r.stderr, RETRY);
        assert.match(r.stderr, reason);
        const calls = f.calls();
        assert.equal(calls.length, 2);
        for (const c of calls) assert.ok(c.stdin.includes("# 仕様"), "作り直しでも入力を渡す");
      });
    }

    it("2 回とも不正なら、理由を出して失敗し、3 回目は呼ばない", async () => {
      const f = sequenceCli(name, [{ out: "sorry" }, { out: wrap([p("b1")]) }, good]);
      await assert.rejects(f.propose(), /回答案の無いブロッカー.*b2/);
      assert.equal(f.calls().length, 2);
    });

    it("1 回目で正しければ、呼ぶのは 1 回で、作り直しは知らせない", () => {
      const f = sequenceCli(name, [good]);
      const r = runDirect(f.command);
      assert.equal(r.status, 0, r.stderr);
      assert.doesNotMatch(r.stderr, RETRY);
      assert.equal(f.calls().length, 1);
    });

    it("CLI の異常終了では作り直さない", () => {
      const f = sequenceCli(name, [{ err: "Not logged in", exit: 1 }, good]);
      const r = runDirect(f.command);
      assert.equal(r.status, 1);
      assert.match(r.stderr, /exited 1: Not logged in/);
      assert.doesNotMatch(r.stderr, RETRY);
      assert.equal(f.calls().length, 1);
    });

    it("CLI を起動できなければ作り直さない", () => {
      const r = runDirect([...propose(name), `--${name}-bin`, "/nonexistent/cli"]);
      assert.equal(r.status, 1);
      assert.match(r.stderr, /起動できません/);
      assert.doesNotMatch(r.stderr, RETRY);
    });

    it("時間切れでは作り直さない", () => {
      const f = sequenceCli(name, [{ hang: true }, good], ["--timeout-ms", "2000"]);
      const r = runDirect(f.command);
      assert.equal(r.status, 1);
      assert.match(r.stderr, /timeout/);
      assert.doesNotMatch(r.stderr, RETRY);
      assert.equal(f.calls().length, 1);
    });

    it("作り直しの 2 回目が CLI のエラーなら、そのエラーで失敗し、3 回目は呼ばない", async () => {
      const f = sequenceCli(name, [{ out: "sorry" }, { err: "boom", exit: 3 }, good]);
      await assert.rejects(f.propose(), /exited 3: boom/);
      assert.equal(f.calls().length, 2);
    });

    it("2 回を合わせて --timeout-ms に収め、2 回目の CLI も残さない", async () => {
      const f = sequenceCli(name, [{ out: "sorry", sleepMs: 3000 }, { hang: true }], ["--timeout-ms", "5000"]);
      const r = runDirect(f.command);
      const end = Date.now();
      assert.equal(r.status, 1);
      assert.match(r.stderr, /timeout/);
      const calls = f.calls();
      assert.equal(calls.length, 2);
      // 2 回目にも 5000ms を与えると、1 回目の開始から 8000ms 以上かかる
      assert.ok(end - calls[0]!.at < 7000, `${end - calls[0]!.at}ms かかった`);
      // 強制終了の直後は、OS が片付けるまで PID が見えることがある
      await until(() => !alive(calls[1]!.pid), "2 回目の CLI が残らない");
    });

    it("ID が長くても、Object の持つ名前や別の質問のキーと同じでも、回答案ができ、不足は失敗にする", () => {
      const ids = ["constructor", "toString", "__proto__", "x".repeat(100), "q1"];
      const stdin = { ...input, blockers: ids.map(blocker) };
      const full = ids.map((id) => p(id));
      const f = sequenceCli(name, [{ out: wrap(full, ids) }]);
      const r = runDirect(f.command, stdin);
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(JSON.parse(r.stdout), full);

      const none = runDirect(sequenceCli(name, [{ out: wrap([]) }]).command, stdin);
      assert.equal(none.status, 1);
      assert.match(none.stderr, /回答案の無いブロッカー.*constructor/);
    });

    it("AI の出力や CLI のエラーに制御文字があっても、stderr には出さない", () => {
      const evil = "\x1b]0;title\x07\x1b[2J\x9b31mEVIL";
      const text: Step = { out: evil };
      const unknownKey: Step = { out: shaped({ proposals: { [evil]: {} } }) };
      for (const [steps, status] of [
        [[text, good], 0],
        [[unknownKey, good], 0],
        [[text, unknownKey], 1],
        [[unknownKey, text], 1],
        [[{ err: evil, exit: 1 }], 1],
      ] as [Step[], number][]) {
        const r = runDirect(sequenceCli(name, steps).command);
        assert.equal(r.status, status, r.stderr);
        assert.match(r.stderr, /EVIL/, "理由は残す");
        assert.doesNotMatch(r.stderr, /[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
      }
    });
  });
}

describe("proposer/claude に渡すスキーマ", () => {
  interface ObjectSchema {
    type: string;
    properties: Record<string, ObjectSchema>;
    required: string[];
    additionalProperties: unknown;
  }
  const assertClosed = (s: ObjectSchema, keys: string[]) => {
    assert.equal(s.type, "object");
    assert.deepEqual(Object.keys(s.properties).sort(), [...keys].sort());
    assert.deepEqual([...s.required].sort(), [...keys].sort());
    assert.equal(s.additionalProperties, false);
  };

  for (const ids of [["b1", "b2"], ["default-branch-unknown", "a.b_c", "__proto__"], ["x".repeat(65), "y".repeat(300)]]) {
    it(`質問の ID によらず短いキーを使い、全件を必須にし、ほかのキーを禁止する: ${ids.map((id) => id.slice(0, 30)).join(", ")}`, () => {
      const f = sequenceCli("claude", [{ out: ok(ids.map((id) => p(id)), ids) }]);
      const r = runDirect(f.command, { ...input, blockers: ids.map(blocker) });
      assert.equal(r.status, 0, r.stderr);
      const args = f.calls()[0]!.args;
      const schema = JSON.parse(args[args.indexOf("--json-schema") + 1]!) as ObjectSchema;
      assertClosed(schema, ["proposals"]);
      const proposals = schema.properties.proposals!;
      const keys = ids.map((_, i) => `q${i + 1}`);
      assertClosed(proposals, keys);
      for (const key of keys) {
        const item = proposals.properties[key]!;
        assert.equal(item.type, "object");
        assert.deepEqual([...item.required].sort(), ["answer", "rationale"]);
        assert.deepEqual([item.properties.answer!.type, item.properties.rationale!.type], ["string", "string"]);
      }
    });
  }
});

describe("proposer/claude のスキーマに合う出力を作れないエラー", () => {
  const error = (subtype?: string) => JSON.stringify({ type: "result", ...(subtype ? { subtype } : {}), is_error: true });
  const SCHEMA_ERROR = error("error_max_structured_output_retries");
  const good: Step = { out: ok(expected) };

  for (const exit of [0, 1]) {
    it(`終了コード ${exit} でも 1 回だけ作り直し、理由を stderr に出す`, () => {
      const f = sequenceCli("claude", [{ out: SCHEMA_ERROR, exit }, good]);
      const r = runDirect(f.command);
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(JSON.parse(r.stdout), expected);
      assert.match(r.stderr, RETRY);
      assert.match(r.stderr, /error_max_structured_output_retries|スキーマ/);
      assert.equal(f.calls().length, 2);
    });

    it(`終了コード ${exit} で 2 回続いたら、理由を出して失敗し、3 回目は呼ばない`, async () => {
      const f = sequenceCli("claude", [{ out: SCHEMA_ERROR, exit }, { out: SCHEMA_ERROR, exit }, good]);
      await assert.rejects(f.propose(), /error_max_structured_output_retries|スキーマ/);
      assert.equal(f.calls().length, 2);
    });
  }

  it("作り直しは、ほかの不正な出力と合わせて 1 回まで", async () => {
    for (const steps of [[{ out: SCHEMA_ERROR, exit: 1 }, { out: "sorry" }, good], [{ out: "sorry" }, { out: SCHEMA_ERROR, exit: 1 }, good]]) {
      const f = sequenceCli("claude", steps);
      await assert.rejects(f.propose());
      assert.equal(f.calls().length, 2);
    }
  });

  for (const [title, step] of [
    ["is_error で、ほかの subtype（終了コード 0）", { out: error("error_during_execution") }],
    ["is_error で、ほかの subtype（終了コード 1）", { out: error("error_max_turns"), exit: 1 }],
    ["is_error で、subtype が無い", { out: error() }],
    ["異常終了で、stdout が JSON でない", { out: "error_max_structured_output_retries", exit: 1 }],
    ["異常終了で、stderr にだけ subtype の名前がある", { err: "error_max_structured_output_retries", exit: 1 }],
  ] as [string, Step][]) {
    it(`作り直さない: ${title}`, () => {
      const f = sequenceCli("claude", [step, good]);
      const r = runDirect(f.command);
      assert.equal(r.status, 1);
      assert.doesNotMatch(r.stderr, RETRY);
      assert.equal(f.calls().length, 1);
    });
  }
});

describe("proposer/copilot の重複したキー", () => {
  const entryJson = (answer = "最大100") => JSON.stringify({ answer, rationale: "既存に合わせる" });
  const raw = (...members: [string, string?][]) => `{"proposals": {${members.map(([key, value]) => `"${key}" : ${value ?? entryJson()}`).join(",\n")}}}`;
  const good: Step = { out: answers(expected) };

  for (const [title, out, id] of [
    ["同じ内容", raw(["q1"], ["q1"], ["q2"]), "b1"],
    ["違う内容で、離れた位置", raw(["q2", entryJson("A")], ["q1"], ["q2", entryJson("B")]), "b2"],
    ["エスケープを解くと同じ", raw(["q1"], ["q\\u0031"], ["q2"]), "b1"],
  ] as [string, string, string][]) {
    it(`1 回作り直し、重複した ID を理由に出す: ${title}`, () => {
      const f = sequenceCli("copilot", [{ out }, good]);
      const r = runDirect(f.command);
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(JSON.parse(r.stdout), expected);
      assert.match(r.stderr, RETRY);
      assert.match(r.stderr, new RegExp(`重複.*${id}`));
      assert.equal(f.calls().length, 2);
    });

    it(`2 回とも重複なら失敗し、3 回目は呼ばない: ${title}`, async () => {
      const f = sequenceCli("copilot", [{ out }, { out }, good]);
      await assert.rejects(f.propose(), new RegExp(`重複.*${id}`));
      assert.equal(f.calls().length, 2);
    });
  }

  it("answer や rationale の文字列の中の、キーに似た文字は数えない", () => {
    const tricky = '例: {"q1": {}, "q2": {}} \\ "q1": }}} \\"';
    const f = sequenceCli("copilot", [{ out: raw(["q1", entryJson(tricky)], ["q2", entryJson(tricky)]) }]);
    const r = runDirect(f.command);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), [p("b1", tricky), p("b2", tricky)]);
    assert.equal(f.calls().length, 1);
  });

  it("回答案の中の項目名と同じ ID があっても、重複にしない", () => {
    const ids = ["answer", "rationale", "proposals"];
    const f = sequenceCli("copilot", [{ out: answers(ids.map((id) => p(id)), ids) }]);
    const r = runDirect(f.command, { ...input, blockers: ids.map(blocker) });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(f.calls().length, 1);
  });
});

describe("CommandProposer", () => {
  it("コマンドが入力を読まずに終了しても、例外で落ちずに失敗を返す", async () => {
    const proposer = new CommandProposer({ command: [process.execPath, "-e", "process.exit(4)"], timeoutMs: 10_000 });
    await assert.rejects(proposer.propose({ ...input, specText: "x".repeat(5_000_000) }), /proposer exited 4/);
  });
});
