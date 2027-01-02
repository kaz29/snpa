import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { describe, it } from "node:test";
import { assertEnglish } from "../../../common/test/english-check.js";

/* 入れた配布物そのものの確認。scripts/with-package.ts から動かす（pnpm test:package） */

const ENTRY = process.env.SNPA_CLI;
assert.ok(ENTRY, "pnpm test:package で動かしてください");
const pkg = resolve(ENTRY, "../..");
const repo = resolve(import.meta.dirname, "../../../..");
const manifest = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8"));

/** 入れたときにできる bin のリンクから起動する。実際の ~/.snpa/stacks に左右されないようにする */
const home = mkdtempSync(join(tmpdir(), "home-"));
const snpa = (...args: string[]) => {
  const r = spawnSync(resolve(pkg, "../../../../bin/snpa"), args, { cwd: home, encoding: "utf8", env: { ...process.env, HOME: home } });
  return { code: r.status, out: r.stdout, err: r.stderr };
};

describe("配布物", () => {
  it("決めたファイルだけが入っている", () => {
    const files = readdirSync(pkg, { recursive: true, withFileTypes: true })
      .filter((e) => !e.isDirectory())
      .map((e) => relative(pkg, join(e.parentPath, e.name)))
      .filter((path) => !path.startsWith("node_modules/"));
    const stacks = execFileSync("git", ["ls-files", "stacks"], { cwd: repo, encoding: "utf8" }).trim().split("\n");
    assert.deepEqual(files.sort(), [
      "LICENSE", "README.md", "package.json",
      "dist/snpa.mjs", "dist/proxy-server.mjs", "dist/egress-server.mjs", "dist/registry-preload.cjs",
      ...stacks.map((path) => `dist/${path}`),
      "dist/skills/snpa-watch/SKILL.md",
    ].sort());
  });

  it("依存は yaml と zod だけ。リポジトリの中でしか解決できない指定を残さない", () => {
    assert.deepEqual(Object.keys(manifest.dependencies).sort(), ["yaml", "zod"]);
    assert.deepEqual(readdirSync(join(pkg, "node_modules")).filter((n) => !n.startsWith(".")).sort(), ["yaml", "zod"]);
    assert.doesNotMatch(JSON.stringify(manifest), /workspace:/);
    assert.equal(manifest.private, undefined);
    assert.equal(manifest.license, "MIT");
    for (const hook of ["preinstall", "install", "postinstall"]) assert.equal(manifest.scripts?.[hook], undefined, hook);
  });

  it("同梱のスタックを、配布物の中から読む", () => {
    const list = snpa("stacks", "list");
    assert.equal(list.code, 0, list.err);
    for (const name of readdirSync(join(repo, "stacks"))) assert.match(list.out, new RegExp(`^${name}\t`, "m"));
    const show = snpa("stacks", "show", "node-pnpm");
    assert.equal(show.code, 0, show.err);
    assert.ok(show.out.includes(join(pkg, "dist/stacks/node-pnpm")), show.out);
  });

  it("doctor は、入れた CLI の実パスを示す", () => {
    const { out, err } = snpa("doctor");
    assert.ok(existsSync(ENTRY));
    assert.ok(out.includes(`CLI の場所は ${ENTRY}`), out + err);
  });

  it("skill install は、packages/ の残らない SKILL.md を書き出す", () => {
    const r = snpa("skill", "install");
    assert.equal(r.code, 0, r.out + r.err);
    const text = readFileSync(join(home, ".claude/skills/snpa-watch/SKILL.md"), "utf8");
    assert.match(text, /^SNPA_LANG=en snpa watch '<runsRoot>' 2>&1$/m);
    assert.match(text, /^SNPA_LANG=en snpa reply '<runsRoot>'$/m);
    assert.match(text, /^SNPA_LANG=en snpa reply '<runsRoot>' issue-12 abort$/m);
    assert.doesNotMatch(text, /packages\/|watch\.mjs/);
    assert.doesNotMatch(text, /(root|top) of (this|the) repository|in this repository/i);
    assertEnglish(text, "SKILL.md");
  });

  it("消した report は、配布物に残らない", () => {
    assert.equal(snpa("report", home).code, 30);
    assert.doesNotMatch(readFileSync(ENTRY, "utf8"), /snpa report/);
  });

  it("watch は、入れた配布物だけで見張りを始める", () => {
    const root = join(home, "runs");
    mkdirSync(join(root, "issue-1", "stops"), { recursive: true });
    const help = snpa("watch", "--help");
    assert.equal(help.code, 0, help.err);
    // 見張りは終わらないので、時間切れで止めて出力を見る
    const r = spawnSync(resolve(pkg, "../../../../bin/snpa"), ["watch", root], { cwd: home, encoding: "utf8", timeout: 5_000 });
    assert.equal(r.signal, "SIGTERM", r.stdout + r.stderr);
    assert.match(r.stdout, /^監視開始 /);
  });
});
