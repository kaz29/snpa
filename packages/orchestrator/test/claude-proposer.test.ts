import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type { Blocker } from "@agent-sandbox/common";
import { CommandProposer } from "../src/adapters/command-proposer.js";
import type { Issue } from "../src/orchestrator/ports.js";

const here = dirname(fileURLToPath(import.meta.url));
const TSX = resolve(here, "../node_modules/.bin/tsx");
const ENTRY = resolve(here, "../src/claude-proposer.ts");

const blocker = (id: string): Blocker => ({ id, kind: "spec_ambiguity", question: `${id} は？`, evidence: "", impact: "", options: [] });
const issue: Issue = { id: "1", number: 1, title: "検索", body: "spec: docs/a.md", url: "https://example.test/1", labels: [], state: "open" };
const input = { issue, blockers: [blocker("b1"), blocker("b2")], specText: "# 仕様" };
const p = (blockerId: string, answer = "最大100") => ({ blockerId, answer, rationale: "既存に合わせる" });
const ok = (proposals: unknown) => JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "", structured_output: { proposals } });

/** 偽の claude を作る。script は Node のコードで、dir に記録用ファイルを置ける。 */
function fake(script: string, extra: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), "fake-claude-"));
  const bin = join(dir, "claude");
  writeFileSync(bin, `#!${process.execPath}\nconst fs = require("node:fs"); const dir = ${JSON.stringify(dir)};\n${script}\n`, { mode: 0o755 });
  const proposer = new CommandProposer({ command: [TSX, ENTRY, "--claude-bin", bin, ...extra], timeoutMs: 30_000 });
  return { dir, propose: () => proposer.propose(input) };
}
const prints = (out: string) => fake(`process.stdout.write(${JSON.stringify(out)});`);

describe("claude-proposer（偽の claude）", () => {
  it("入力を stdin で渡し、回答案をブロッカーの順に返す（空の回答も可）", async () => {
    const f = fake(
      `fs.writeFileSync(dir + "/seen.json", JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), files: fs.readdirSync("."), env: process.env, stdin: JSON.parse(fs.readFileSync(0, "utf8")) }));
       process.stdout.write(${JSON.stringify(ok([p("b2", ""), p("b1")]))});`,
      ["--model", "sonnet"],
    );
    const vars = { GITHUB_TOKEN: "secret-token", CLAUDE_CODE_OAUTH_TOKEN: "subscription", ANTHROPIC_API_KEY: "pay-as-you-go" };
    const before = { ...process.env };
    Object.assign(process.env, vars);
    try {
      assert.deepEqual(await f.propose(), [p("b1"), p("b2", "")]);
    } finally {
      for (const k of Object.keys(vars)) {
        if (before[k] === undefined) delete process.env[k];
        else process.env[k] = before[k];
      }
    }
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

describe("CommandProposer", () => {
  it("コマンドが入力を読まずに終了しても、例外で落ちずに失敗を返す", async () => {
    const proposer = new CommandProposer({ command: [process.execPath, "-e", "process.exit(4)"], timeoutMs: 10_000 });
    await assert.rejects(proposer.propose({ ...input, specText: "x".repeat(5_000_000) }), /proposer exited 4/);
  });
});
