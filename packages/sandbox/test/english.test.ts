import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { afterEach, describe, it } from "node:test";
import { assertEnglish, englishEnv, expectEnglish, node, TSX } from "../../common/test/english-check.js";
import { killAll, start } from "./follow-display.js";
import { ago, close, ended, prOf, putEvents, putStatus, putStop, tmp, write } from "./list-helpers.js";

/*
 * SNPA_LANG=en の別プロセスで、sandbox の CLI を動かす。渡す値は ASCII だけにして、
 * 出力に日本語があれば、snpa 自身の文が訳されていないと分かるようにする。
 */
const BIN = resolve(import.meta.dirname, "../bin/snpa.mjs");
const snpa = (args: string[], env: Record<string, string> = {}, cwd?: string) => node([BIN, ...args], { env, cwd });

function stacks(defs: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "stacks-"));
  for (const [name, yaml] of Object.entries(defs)) {
    mkdirSync(join(dir, name));
    writeFileSync(join(dir, name, "stack.yaml"), yaml);
  }
  return dir;
}

const question = { id: "q1", kind: "other" as const, question: "limit?", evidence: "spec.md", impact: "tests", options: [{ label: "100", description: "same as others" }] };
const stopOf = (kind: "blocked" | "loop_exceeded" | "failed" | "needs_human" = "blocked") => ({ kind, message: "stopped", blockers: kind === "blocked" ? [question] : [] });

afterEach(killAll);

describe("英語の表示: 使い方と引数の誤り", () => {
  it("--help", async () => {
    expectEnglish(await snpa(["--help"]), 0, "usage:", "snpa run --spec", "snpa doctor", "--max-loops");
  });

  it("引数の誤り", async () => {
    for (const args of [[], ["nope"], ["run", "--bogus"], ["run"], ["status"], ["clean"]]) {
      expectEnglish(await snpa(args), 30, "usage:");
    }
    expectEnglish(await snpa(["run", "--spec", "a.md", "--stack", "s", "--max-loops", "99"]), 30, "--max-loops", "99");
    expectEnglish(await snpa(["run", "--issue", "abc", "--stack", "s"]), 30, "--issue", "abc");
  });

  it("request が読めないか、不正", async () => {
    const dir = tmp();
    expectEnglish(await snpa(["run", "--request", join(dir, "none.json")]), 30, "none.json");
    writeFileSync(join(dir, "bad.json"), "{}");
    expectEnglish(await snpa(["run", "--request", join(dir, "bad.json")]), 30, "bad.json", "schemaVersion");
    writeFileSync(join(dir, "array.json"), "[]");
    expectEnglish(await snpa(["run", "--request", join(dir, "array.json")]), 30, "array.json");
  });
});

describe("英語の表示: stacks", () => {
  const user = () => stacks({
    own: "image: node:22\ntest: pnpm test\n",
    "node-pnpm": "extends: node-pnpm\nlint: null\nenv:\n  CI: null\n  A: b\n",
  });

  it("list、show、validate（出所の表示を含む）", async () => {
    const dir = user();
    for (const args of [["list"], ["show", "own"], ["show", "node-pnpm"], ["validate"], ["validate", "own"]]) {
      expectEnglish(await snpa(["stacks", ...args, "--stacks-dir", dir]), 0);
    }
  });

  it("定義の誤り", async () => {
    const dir = stacks({
      missing: "image: x\n",
      values: [
        "image: x", "test: x", "depDirs: [../a, 'a/*', .git]", "allowHosts: ['http://x']", "env: { '1A': x, HOME: x }",
        "registries:", "  - { scope: nope, host: a.example.com, tokenEnv: 'a b' }", "  - { scope: '@a', host: b.example.com, tokenEnv: GITHUB_TOKEN }",
        "  - { scope: '@a', host: b.example.com, tokenEnv: ghp_abcdefghijklmnop1234 }", "  - { scope: '@b', host: c.example.com, tokenEnv: ONE }", "  - { scope: '@c', host: c.example.com, tokenEnv: TWO }",
        "composerAuth:", "  - { type: github, tokenEnv: GITHUB_TOKEN }", "  - { type: github, tokenEnv: A }",
        "  - { type: bearer, host: github.com, tokenEnv: B }", "  - { type: bearer, host: d.example.com, tokenEnv: C }", "  - { type: bearer, host: d.example.com, tokenEnv: D }",
        "limits: { memory: 1m }", "services: { BAD_: { image: x, ready: x }, claude-proxy: { image: x, ready: x } }", "",
      ].join("\n"),
      other: "image: x\ntest: x\ncomposerAuth: [{ type: nope }]\n",
      composer: "image: x\ntest: x\nenv: { COMPOSER_AUTH: x }\n",
      files: "image: x\ntest: x\nconventions: none.md\n",
      yaml: "image: [\n",
      parent: "extends: nope\n",
      userparent: "extends: files\n",
    });
    const all = await snpa(["stacks", "validate", "--stacks-dir", dir]);
    expectEnglish(all, 30, "NG values", "NG other", "NG files", "NG parent", "none.md", "depDirs", "registries", "composerAuth", "services");
    expectEnglish(await snpa(["stacks", "list", "--stacks-dir", dir]), 0, "values");
    expectEnglish(await snpa(["stacks", "show", "values", "--stacks-dir", dir]), 30, "values");
    expectEnglish(await snpa(["stacks", "show", "nope", "--stacks-dir", dir]), 30, "nope");
    expectEnglish(await snpa(["stacks", "show", "a b", "--stacks-dir", dir]), 30, "a b");
  });
});

describe("英語の表示: status", () => {
  const review = (verdict: "approve" | "changes_requested", openFindings: number) => ({ verdict, openFindings, summary: "fine" });

  it("1 件の run: どの状態でも", async () => {
    const error = { code: "X_FAILED", message: "boom", retryable: true };
    const sha = "abcdef0123";
    const cases = {
      running: {},
      stale: { heartbeatAt: ago(60 * 60_000), loop: { current: 0, max: 5 }, phase: null },
      succeeded: { ...ended("succeeded", 2 * 3_600_000), pr: prOf(1), headSha: sha, pushedSha: sha, lastReview: review("approve", 0) },
      blocked: { ...ended("blocked"), blockers: [question] },
      loop: { ...ended("loop_exceeded"), headSha: sha, pushedSha: "1234567", lastReview: review("changes_requested", 3) },
      retry: { ...ended("failed"), error },
      fatal: { ...ended("failed"), error: { ...error, retryable: false } },
      cancelled: ended("cancelled"),
    };
    for (const [name, over] of Object.entries(cases)) {
      const dir = join(tmp(), name);
      putStatus(dir, over);
      putEvents(dir, ...Array.from({ length: 7 }, (_, i) => ({ type: "log", level: "warn", message: `warning-${i}` })));
      expectEnglish(await snpa(["status", dir]), 0, name, "warning-6");
    }
  });

  it("読めないとき", async () => {
    const none = join(tmp(), "none");
    expectEnglish(await snpa(["status", none]), 30, none);
    const broken = tmp();
    write(join(broken, "out", "status.json"), "{");
    expectEnglish(await snpa(["status", join(broken, "out")]), 30, "status.json");
  });

  it("一覧: どの分類でも", async () => {
    const root = tmp();
    const at = (name: string) => join(root, name);
    putStatus(at("running"));
    putStatus(at("first"), { loop: { current: 0, max: 5 }, phase: null });
    putStatus(at("silent"), { heartbeatAt: ago(3_600_000) });
    for (const kind of ["blocked", "loop_exceeded", "failed", "needs_human"] as const) putStop(at(`stop-${kind}`), stopOf(kind));
    putStop(at("drafted"), stopOf());
    write(join(at("drafted"), "stops", "001.draft.json"), JSON.stringify({ schemaVersion: 1, stopId: "001", proposals: [{ blockerId: "q1", answer: "a", rationale: "r" }], generatedAt: ago(0), proposer: "claude" }));
    putStatus(at("retryable"), { ...ended("failed"), error: { code: "X", message: "m", retryable: true } });
    putStatus(at("cancelled"), ended("cancelled"));
    write(join(at("unreadable"), "out", "status.json"), "{");
    mkdirSync(join(at("preparing"), "out"), { recursive: true });
    putStatus(at("preparing"), {});
    putStatus(at("done"), { ...ended("succeeded"), pr: prOf(2) });
    for (const reason of ["aborted", "issue_closed", "resumed"] as const) {
      const dir = at(`closed-${reason}`);
      putStatus(dir, ended("blocked"));
      close(dir, putStop(dir, stopOf()), reason);
    }
    for (let i = 0; i < 6; i++) putStatus(at(`old-${i}`), ended("succeeded", (i + 2) * 3_600_000));
    expectEnglish(await snpa(["status", root]), 0, "running", "stop-blocked", "closed-aborted", "done");
  });

  it("一覧: 空の場所と、指定の誤り", async () => {
    const empty = tmp();
    expectEnglish(await snpa(["status", empty]), 30, empty);
    const root = tmp();
    putStatus(join(root, "issue-1"));
    const none = join(root, "none");
    for (const args of [[root, none], [root, root], [root, join(root, "issue-1")]]) expectEnglish(await snpa(["status", ...args]), 30, root);
    expectEnglish(await snpa(["status", "--follow", root]), 30, "--follow", "snpa watch");
  });

  it("--follow: 出来事と結果", async () => {
    const dir = tmp();
    const phase = (name: string, loop: number, ok: boolean) => [
      { type: "phase_started", phase: name, loop },
      { type: "phase_finished", phase: name, loop, ok, durationMs: 3_700_000 },
    ];
    putStatus(dir, { ...ended("failed"), error: { code: "X_FAILED", message: "boom", retryable: true } });
    putEvents(dir,
      { type: "run_started", stack: "s", maxLoops: 5 },
      ...phase("spec_analysis", 0, true),
      { type: "phase_started", phase: "test_impl", loop: 1 },
      { type: "tests_ran", loop: 1, ok: false, command: "pnpm test", exitCode: 1 },
      ...phase("prod_impl", 1, false),
      { type: "tests_ran", loop: 1, ok: false, command: "pnpm test", timedOut: true },
      { type: "tests_ran", loop: 1, ok: true },
      ...phase("review", 1, true),
      { type: "review_result", loop: 1, verdict: "changes_requested", openFindings: 2 },
      { type: "review_result", loop: 2, verdict: "approve", openFindings: 0 },
      ...phase("finalize", 2, true),
      { type: "pushed", branch: "ai/x", sha: "abcdef0123" },
      { type: "pr_created", url: "https://github.com/o/r/pull/1", number: 1 },
      { type: "spec_commit", sha: "abcdef0123", files: ["spec.md"] },
      { type: "blocked", blockerIds: ["q1"] },
      { type: "error", error: { code: "X_FAILED", message: "boom", retryable: true } },
      { type: "log", level: "error", message: "bad" },
      { type: "log", level: "warn", message: "careful" },
    );
    const p = start([BIN, "status", "--follow", dir], { env: englishEnv() as Record<string, string> });
    await p.waitFor((o) => /X_FAILED[^]*careful[^]*X_FAILED/.test(o), "出来事と結果");
    await p.interrupt();
    assertEnglish(p.out());
    assert.match(p.out(), /https:\/\/github\.com\/o\/r\/pull\/1/);
  });
});

describe("英語の表示: clean と doctor", () => {
  it("clean: 出力先が無い、実行中、記録が読めない", async () => {
    const none = join(tmp(), "none");
    expectEnglish(await snpa(["clean", "--output-dir", none]), 30, none);
    const dir = tmp();
    putStatus(dir);
    expectEnglish(await snpa(["clean", "--output-dir", join(dir, "out")]), 10, basename(dir));
    const broken = tmp();
    write(join(broken, "status.json"), "{");
    expectEnglish(await snpa(["clean", "--output-dir", broken]), 10, "status.json", "clean");
  });

  it("clean: 成功したとき（docker は偽物）", async () => {
    const bin = tmp();
    writeFileSync(join(bin, "docker"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const run = tmp();
    mkdirSync(join(run, "out"));
    mkdirSync(join(run, "work"));
    const r = await snpa(["clean", "--output-dir", join(run, "out")], { PATH: `${bin}:${process.env.PATH}` });
    expectEnglish(r, 0, "volume", "rm -rf");
  });

  it("doctor: 足りないものがあるとき（docker は偽物）。注意の行の印は WARN", async () => {
    const bin = tmp();
    writeFileSync(join(bin, "docker"), "#!/bin/sh\necho 'cannot connect'\nexit 1\n", { mode: 0o755 });
    const dir = stacks({
      good: "image: x\ntest: x\nregistries: [{ scope: '@a', host: a.example.com, tokenEnv: NO_SUCH_TOKEN }]\ncomposerAuth: [{ type: github, tokenEnv: NO_SUCH_COMPOSER }]\n",
      bad: "image: x\n",
    });
    const r = await snpa(["doctor", "--stacks-dir", dir], {
      PATH: `${bin}:${process.env.PATH}`,
      // git の名前が無いと、注意の行が出る
      GIT_COMMITTER_NAME: "", GIT_COMMITTER_EMAIL: "", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
    });
    expectEnglish(r, 30, /^NG {3}/m, /^WARN/m, "GITHUB_TOKEN", "NO_SUCH_TOKEN", "NO_SUCH_COMPOSER");
  });

  it("doctor: そろっているときと、値の誤り（docker は偽物）", async () => {
    const bin = tmp();
    writeFileSync(join(bin, "docker"), "#!/bin/sh\n[ \"$1\" = version ] && { echo '29.0.0 linux/arm64'; exit 0; }\nexit 1\n", { mode: 0o755 });
    const dir = stacks({
      good: "image: x\ntest: x\nenv: { A: same-as-github-token-value }\nregistries: [{ scope: '@a', host: a.example.com, tokenEnv: REG }]\ncomposerAuth: [{ type: github, tokenEnv: COMP }]\n",
    });
    const env = { PATH: `${bin}:${process.env.PATH}`, CLAUDE_CODE_OAUTH_TOKEN: "dummy-claude-token", ANTHROPIC_API_KEY: "k", GITHUB_TOKEN: "same-as-github-token-value" };
    for (const [REG, COMP] of [["registry-token-0123456789", "github_pat_0123456789abcdef"], ["short", "x y"], ["same-as-github-token-value", "gho_0123456789abcdefghij"]] as const) {
      const r = await snpa(["doctor", "--stacks-dir", dir, "--stack", "good"], { ...env, REG, COMP });
      expectEnglish(r, 30, "REG", "COMP");
      assert.doesNotMatch(r.out, /same-as-github-token-value|gho_0123/);
    }
  });

  it("doctor: API キーの確認の結果（API は偽物）", async () => {
    const script = join(tmp(), "doctor.mts");
    writeFileSync(script, `
      const { diagnose } = await import(${JSON.stringify(join(import.meta.dirname, "../src/doctor.ts"))});
      for (const status of [200, 401, 529, 0]) {
        const fetch = async () => { if (!status) throw new Error("offline"); return new Response("{}", { status }); };
        for (const c of await diagnose({ env: { ANTHROPIC_API_KEY: "sk-ant-test" }, fetch })) console.log(c.level, c.name, c.detail);
      }
      for (const c of await diagnose({ env: { ANTHROPIC_API_KEY: "a b" } })) console.log(c.level, c.name, c.detail);
    `);
    expectEnglish(await node(["--import", TSX, script]), 0, "HTTP 529", "offline");
  });
});
