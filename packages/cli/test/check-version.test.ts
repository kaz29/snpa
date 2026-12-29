import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";

const SCRIPT = resolve(import.meta.dirname, "../scripts/check-version.ts");
const TSX = import.meta.resolve("tsx");
const manifest = (version: string, over = {}) => JSON.stringify({ name: "@snpa/cli", version, dependencies: { zod: "^4.0.0" }, ...over });

/** v0.9.0 と v0.10.0 を公開した後のリポジトリ */
function repo({ tags = ["v0.9.0", "v0.10.0"] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "check-version-"));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...args], { cwd: dir, encoding: "utf8" });
  const commit = (files: Record<string, string | null>) => {
    for (const [path, text] of Object.entries(files)) {
      if (text === null) rmSync(join(dir, path));
      else {
        mkdirSync(dirname(join(dir, path)), { recursive: true });
        writeFileSync(join(dir, path), text);
      }
    }
    git("add", "-A");
    git("commit", "-q", "-m", "x");
  };
  git("init", "-q");
  commit({ "packages/cli/package.json": manifest("0.10.0"), "packages/common/src/a.ts": "1", "stacks/go/stack.yaml": "1" });
  for (const tag of tags) git("tag", tag);
  return {
    commit,
    /** 直前のコミットからの変更を PR とみなして調べる */
    check: () => {
      const r = spawnSync(process.execPath, ["--import", TSX, SCRIPT, "HEAD^1"], { cwd: dir, encoding: "utf8" });
      return { code: r.status, out: r.stdout + r.stderr };
    },
  };
}

describe("版の上げ忘れの点検", { concurrency: 4 }, () => {
  for (const [name, files] of Object.entries<Record<string, string | null>>({
    "共有コード": { "packages/common/src/a.ts": "2" },
    "日本語の名前のファイル": { "packages/sandbox/src/日本語.ts": "1" },
    "スタックの削除": { "stacks/go/stack.yaml": null },
    "配るスキル": { ".claude/skills/snpa-watch/SKILL.md": "1" },
    "配布物の外への移動": { "packages/common/src/a.ts": null, "docs/a.ts": "1" },
    "依存": { "packages/cli/package.json": manifest("0.10.0", { dependencies: { zod: "^4.1.0" } }) },
  })) {
    it(`版を上げないと、変えたファイルと直し方を示して止める: ${name}`, () => {
      const r = repo();
      r.commit(files);
      const { code, out } = r.check();
      assert.equal(code, 1, out);
      assert.ok(out.includes(Object.keys(files)[0]!), out);
      assert.match(out, /0\.10\.0/);
      assert.match(out, /skip-version/);
    });
  }

  it("版を上げれば通る。公開するまでは、続く変更も通る", () => {
    const r = repo();
    r.commit({ "packages/common/src/a.ts": "2", "packages/cli/package.json": manifest("0.11.0") });
    assert.equal(r.check().code, 0);
    r.commit({ "packages/common/src/a.ts": "3" });
    assert.equal(r.check().code, 0);
  });

  it("公開済みより古い版にしたら止める", () => {
    const r = repo();
    r.commit({ "packages/common/src/a.ts": "2", "packages/cli/package.json": manifest("0.9.1") });
    assert.equal(r.check().code, 1);
  });

  it("配布物が変わらない変更は通す。前の変更で版を上げていなくても止めない", () => {
    const r = repo();
    r.commit({ "packages/common/src/a.ts": "2" });
    r.commit({ "docs/a.md": "1", "packages/cli/test/a.test.ts": "1", "packages/cli/README.md": "1", "packages/cli/package.json": manifest("0.10.0", { scripts: { test: "x" }, devDependencies: { tsx: "1" } }) });
    const { code, out } = r.check();
    assert.equal(code, 0, out);
  });

  it("公開済みの版が分からなければ、通さずに止める", () => {
    const r = repo({ tags: ["v1", "vnext"] });
    r.commit({ "packages/common/src/a.ts": "2" });
    const { code, out } = r.check();
    assert.equal(code, 1);
    assert.match(out, /タグ/);
  });
});
