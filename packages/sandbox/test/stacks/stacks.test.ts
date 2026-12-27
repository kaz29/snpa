import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { RunRequest } from "@snpa/common";
import { cacheVolume, Sandbox } from "../../src/container.js";
import { BUNDLED_STACKS_DIR, listStacks, loadStack } from "../../src/stack.js";
import { caches, cleanUp, noDocker, sh, track } from "../container-helpers.js";
import { inspectClone } from "../../src/workspace.js";

/* 同梱のスタックを、本物のイメージとレジストリで動かす（pnpm test:stacks）。Claude の API は呼ばない。 */

/** 実装中の Claude と同じように、依存を足すコマンド */
const ADD: Record<string, string> = {
  "node-npm": "npm install is-odd@3.0.1",
  "node-pnpm": "pnpm add is-odd@3.0.1",
  "php-composer": "composer require psr/clock:1.0.0 && composer audit",
};

describe("同梱のスタック", { skip: noDocker, concurrency: true }, () => {
  after(cleanUp);
  for (const { name } of listStacks(BUNDLED_STACKS_DIR)) {
    it(`${name}: setup、テスト、依存の追加が、制限の中で通る`, { timeout: 300_000 }, async () => {
      const loaded = loadStack(BUNDLED_STACKS_DIR, name);
      assert.ok(loaded.ok && ADD[name], "サンプルと ADD を用意する");
      const { stack } = loaded;
      const root = mkdtempSync(join(tmpdir(), "stacks-real-"));
      const workdir = join(root, "work");
      cpSync(fileURLToPath(new URL(name, import.meta.url)), workdir, { recursive: true });
      sh("git", ["init", "-q", "-b", "ai/issue-1", workdir]);
      sh("git", ["add", "."], workdir);
      sh("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"], workdir);
      mkdirSync(join(root, "out"));
      const req = RunRequest.parse({
        schemaVersion: 1, runId: "issue-1", issue: { id: "1", title: "t" }, specPath: "spec.md", stack: name, maxLoops: 1,
        outputDir: join(root, "out"), workdir, git: { branch: "ai/issue-1", baseSha: sh("git", ["rev-parse", "HEAD"], workdir) }, github: { owner: "o", repo: "r" },
      });
      track(req.outputDir, workdir);
      caches.push(cacheVolume(inspectClone(workdir), name));

      const warnings: string[] = [];
      const sandbox = await Sandbox.start({ req, stack, auth: "CLAUDE_CODE_OAUTH_TOKEN", signal: new AbortController().signal, onLine: () => {}, log: () => {}, warn: (m) => warnings.push(m) });
      try {
        // 2 回目の setup は、依存がすでにある状態からのやり直し
        for (const command of ["claude --version", stack.test, ...(stack.lint ? [stack.lint] : []), ADD[name], ...stack.setup, stack.test]) {
          const r = await sandbox.exec(command, { timeoutMs: 120_000 });
          assert.equal(r.code, 0, `${command}\n${r.tail}`);
        }
        assert.deepEqual(warnings, [], "断られた通信が無い");
      } finally {
        await sandbox.remove();
      }
    });
  }
});
