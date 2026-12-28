import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";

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

  it("使い方には、sandbox とオーケストレーターの両方のコマンドが出る", () => {
    const help = snpa(["--help"]);
    assert.equal(help.code, 0, help.err);
    for (const c of ["snpa run --spec", "snpa doctor", "snpa start", "snpa reply", "snpa report", "snpa propose"]) assert.ok(help.out.includes(c), c);
    for (const args of [[], ["strat"]]) {
      const r = snpa(args);
      assert.equal(r.code, 30, args.join(" "));
      assert.match(r.err, /snpa start/);
    }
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
    const claude = fakeClaude(`console.log(${JSON.stringify(JSON.stringify({ is_error: false, structured_output: { proposals } }))})`);
    const input = JSON.stringify({ issue: { number: 1, title: "t", body: "b" }, blockers: [{ id: "b1", kind: "other", question: "?" }], specText: null });
    const r = snpa(["propose", "claude", "--claude-bin", claude], { input });
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(JSON.parse(r.out), proposals);
    for (const args of [["propose"], ["propose", "codex"]]) {
      const bad = snpa(args);
      assert.equal(bad.code, 1);
      assert.match(bad.err, /snpa propose <claude\|copilot>/);
    }
  });

  it("reply: 停止が無ければその旨を表示する", () => {
    const root = join(tmp(), "runs");
    mkdirSync(root);
    const r = snpa(["reply", root]);
    assert.deepEqual([r.code, r.out], [0, "未解決の停止はありません\n"], r.err);
    assert.match(snpa(["reply"]).err, /snpa reply <runsRoot>/);
  });
});
