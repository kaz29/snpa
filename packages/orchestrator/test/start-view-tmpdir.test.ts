import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

/* 一時ディレクトリがシンボリックリンクを含む環境（macOS の既定など）でのテスト（docs/specs/issue-289.md） */

describe("TMPDIR がシンボリックリンクを含むパス", () => {
  it("start-view.e2e.test.ts の、端末に回答のコマンドを出すテストが通る", { timeout: 180_000 }, () => {
    const base = mkdtempSync(join(tmpdir(), "link-"));
    try {
      mkdirSync(join(base, "real"));
      symlinkSync(join(base, "real"), join(base, "tmp"));
      const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: join(base, "tmp"), SNPA_LANG: "ja" };
      delete env.NODE_TEST_CONTEXT; // 残っていると、子の node --test が結果を親に送ってしまう
      const r = spawnSync(process.execPath, ["--import", "tsx", "--test", "--test-reporter=tap", "--test-name-pattern", "端末の停止には", "test/start-view.e2e.test.ts"], {
        cwd: fileURLToPath(new URL("../", import.meta.url)),
        env,
        encoding: "utf8",
        timeout: 150_000,
      });
      const output = r.stdout + r.stderr;
      assert.equal(r.status, 0, output);
      assert.match(output, /^# pass 1$/m, output);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
