import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { SNPA } from "./helpers.js";

/* Copilot 版の proposer は消した（issue #250）。設定に残っている人が、替え方に気づけることを確かめる */

const tmp = () => mkdtempSync(join(tmpdir(), "snpa-copilot-removed-"));

/** 呼ばれたことを記録する偽の copilot。これが入っているマシンでも、使わずに失敗する */
function fakeCopilot() {
  const dir = tmp();
  const bin = join(dir, "copilot");
  const called = join(dir, "called");
  writeFileSync(bin, `#!${process.execPath}\nrequire("node:fs").writeFileSync(${JSON.stringify(called)}, ""); console.log("1.2.3");\n`, { mode: 0o755 });
  return { bin, called };
}

/** 常駐してしまった場合に備えて、時間を区切る。そのときは status が null になる */
function snpa(args: string[], input = "") {
  // このテストを herdr の中で動かしても、本物には伝えない
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("HERDR_")));
  const r = spawnSync(process.execPath, [SNPA, ...args], {
    cwd: tmpdir(), encoding: "utf8", input, timeout: 30_000, killSignal: "SIGKILL", env: { ...env, GITHUB_TOKEN: "dummy-token" },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

/** 消したことと、替え方（Claude 版か、自作のコマンド）が分かる */
function assertGuides(text: string) {
  assert.match(text, /copilot/i);
  assert.match(text, /消し|削除|廃止/);
  assert.match(text, /propose(", ?"| )claude/);
  assert.match(text, /自作/);
}

const config = (command: string[], name = "r") => ({
  repo: { owner: "o", name, cloneUrl: join(tmpdir(), "none"), apiBase: "http://127.0.0.1:9" },
  proposer: { command },
});

function writeConfig(command: string[]) {
  const dir = tmp();
  const path = join(dir, "config.json");
  writeFileSync(path, JSON.stringify({ ...config(command), runsRoot: join(dir, "runs") }));
  return path;
}

/** 置き場に、Claude 版のプロジェクトと、Copilot 版が残ったプロジェクトを作る */
function projects(copilot: string[]) {
  const dir = tmp();
  for (const [name, command] of [["new-api", ["snpa", "propose", "claude"]], ["old-api", copilot]] as const) {
    mkdirSync(join(dir, name));
    writeFileSync(join(dir, name, "config.yaml"), JSON.stringify(config([...command], name)));
  }
  return dir;
}

describe("snpa propose copilot は、消したことと替え方を示して失敗する", () => {
  const input = JSON.stringify({ issue: { number: 1, title: "t", body: "b" }, blockers: [{ id: "b1", kind: "other", question: "?" }], specText: null });

  for (const [title, args] of [["引数なし", []], ["--check", ["--check"]], ["以前の引数", ["--model", "some-model", "--timeout-ms", "1000"]]] as const) {
    it(`${title}: 終了コード 1。stdout には何も出さず、copilot を呼ばない`, () => {
      const f = fakeCopilot();
      const r = snpa(["propose", "copilot", "--copilot-bin", f.bin, ...args], input);
      assert.equal(r.code, 1, r.err);
      assert.equal(r.out, "");
      assertGuides(r.err);
      assert.ok(!existsSync(f.called), "copilot を呼ばない");
    });
  }
});

describe("proposer.command に snpa propose copilot が残っている設定", () => {
  const command = () => ["snpa", "propose", "copilot", "--copilot-bin", fakeCopilot().bin];

  it("snpa start --check: proposer.command が NG になり、替え方を示す。ほかの点検も続ける", () => {
    const r = snpa(["start", "--check", writeConfig(command())]);
    assert.equal(r.code, 1, r.err);
    assert.match(r.out, /^NG {3}proposer\.command: /m);
    assertGuides(r.out);
    assert.match(r.out, /sandbox\.cli: /);
  });

  it("snpa start: 常駐せずに止まり、替え方を示す", () => {
    const path = writeConfig(command());
    const r = snpa(["start", path]);
    assert.equal(r.code, 2, r.out + r.err);
    assertGuides(r.err);
    assert.doesNotMatch(r.out, /waiting for issues/);
  });

  it("snpa start --all --check: そのプロジェクトの proposer.command が NG になる", () => {
    const r = snpa(["start", "--all", "--check", "--projects-dir", projects(command())]);
    assert.equal(r.code, 1, r.err);
    const old = r.out.slice(r.out.indexOf("== old-api"));
    assert.match(old, /^NG {3}proposer\.command: /m);
    assertGuides(old);
  });

  it("snpa start --all: どのプロジェクトも起動せず、プロジェクト名と替え方を示す", () => {
    const r = snpa(["start", "--all", "--projects-dir", projects(command())]);
    assert.equal(r.code, 2, r.out + r.err);
    assert.match(r.err, /old-api/);
    assert.doesNotMatch(r.err, /new-api/);
    assertGuides(r.err);
    assert.doesNotMatch(r.out, /waiting for issues/);
  });

  for (const pkg of ["@snpa/cli", "@snpa/cli@0.11.1", "@snpa/cli@latest"]) {
    it(`npx ${pkg} で呼ぶ設定でも、snpa start は常駐せずに止まり、替え方を示す`, () => {
      const r = snpa(["start", writeConfig(["npx", pkg, "propose", "copilot"])]);
      assert.equal(r.code, 2, r.out + r.err);
      assertGuides(r.err);
      assert.doesNotMatch(r.out, /waiting for issues/);
    });
  }

  it("自作のコマンドは、引数に propose copilot があっても止めない", () => {
    const own = [process.execPath, "-e", "process.exit(0)", "--", "propose", "copilot"];
    const r = snpa(["start", "--check", writeConfig(own)]);
    assert.match(r.out, /^OK {3}proposer\.command: /m, r.out + r.err);
  });
});

describe("Copilot 版の proposer の文書", () => {
  const ROOT = resolve(import.meta.dirname, "../../..");

  it("オーケストレーターの文書は、消した実装と引数を案内しない", () => {
    for (const doc of ["docs/orchestrator.md", "packages/orchestrator/README.md"]) {
      assert.doesNotMatch(readFileSync(join(ROOT, doc), "utf8"), /copilot-cli\.ts|--copilot-bin/, doc);
    }
  });

  it("決定と理由が docs/decisions/ にある", () => {
    assert.ok(readdirSync(join(ROOT, "docs/decisions")).some((f) => /^D250-[a-z0-9-]+\.md$/.test(f)));
  });
});
