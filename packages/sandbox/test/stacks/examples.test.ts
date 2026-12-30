import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { RunRequest } from "@snpa/common";
import { cacheVolume, runKey, Sandbox } from "../../src/container.js";
import { loadStack } from "../../src/stack.js";
import { inspectClone } from "../../src/workspace.js";
import { caches, cleanUp, noDocker, sh, track } from "../container-helpers.js";

/* 写して使うサンプルのスタックを、README の手順どおりにビルドして、小さなアプリで動かす（pnpm test:stacks）。Claude の API は呼ばない。 */

const NAME = "php-cakephp-postgres";
const SAMPLE = fileURLToPath(new URL(`../../../../examples/stacks/${NAME}`, import.meta.url));
const APP = fileURLToPath(new URL(NAME, import.meta.url));
/** サンプルの stack.yaml を書き換えずに使うので、そこに書いた名前でビルドする */
const IMAGE = "my-cakephp:8.4";

describe("サンプルのスタック", { skip: noDocker }, () => {
  after(cleanUp);

  it(`${NAME}: CakePHP のアプリの setup、テスト、lint、依存の追加が、PostgreSQL につないで制限の中で通る`, { timeout: 540_000 }, async () => {
    assert.ok(
      existsSync(join(APP, "composer.lock")),
      `${APP}/composer.lock がありません。そのディレクトリで次を実行してコミットする:\n` +
        `docker run --rm -v "$PWD":/app -w /app ${IMAGE} composer update --no-install --no-scripts`,
    );
    sh("docker", ["build", "-q", "-t", IMAGE, SAMPLE]);

    const root = mkdtempSync(join(tmpdir(), "examples-real-"));
    const stacksDir = join(root, "stacks");
    cpSync(SAMPLE, join(stacksDir, NAME), { recursive: true });
    const loaded = loadStack(stacksDir, NAME);
    assert.ok(loaded.ok, loaded.ok ? "" : loaded.errors.join("\n"));
    const { stack } = loaded;
    assert.equal(stack.image, IMAGE);
    assert.ok(stack.lint, "lint がある");

    const workdir = join(root, "work");
    cpSync(APP, workdir, { recursive: true });
    sh("git", ["init", "-q", "-b", "ai/issue-1", workdir]);
    sh("git", ["add", "."], workdir);
    sh("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"], workdir);
    mkdirSync(join(root, "out"));
    const req = RunRequest.parse({
      schemaVersion: 1, runId: "issue-1", issue: { id: "1", title: "t" }, specPath: "spec.md", stack: NAME, maxLoops: 1,
      outputDir: join(root, "out"), workdir, git: { branch: "ai/issue-1", baseSha: sh("git", ["rev-parse", "HEAD"], workdir) }, github: { owner: "o", repo: "r" },
    });
    track(req.outputDir, workdir);
    caches.push(cacheVolume(inspectClone(workdir), NAME));
    const db = `snpa-svc-${runKey(req.outputDir)}-db`;
    const hasTable = () => sh("docker", ["exec", "-e", "PGPASSWORD=test", db, "psql", "-h", "127.0.0.1", "-U", "test", "-d", "test", "-tAc", "SELECT to_regclass('public.notes') IS NOT NULL"]);

    const warnings: string[] = [];
    const sandbox = await Sandbox.start({ req, stack, auth: "CLAUDE_CODE_OAUTH_TOKEN", signal: new AbortController().signal, onLine: () => {}, log: () => {}, warn: (m) => warnings.push(m) });
    const run = async (command: string) => {
      const r = await sandbox.exec(command, { timeoutMs: 180_000 });
      assert.equal(r.code, 0, `${command}\n${r.tail}`);
    };
    try {
      await run("claude --version");
      await run(stack.test);
      assert.equal(hasTable(), "t", "テーブルは PostgreSQL のサービスに作られる");
      // 残ると、マイグレーションを直した後のテストが、古いテーブル定義で動く
      await run('test -z "$(find tmp/cache/models -type f 2>/dev/null)"');
      await run(stack.lint);
      // 実装中の Claude と同じように依存を足し、setup からやり直す
      await run("test ! -e vendor/psr/cache && composer require psr/cache:3.0.0 && composer audit && test -f vendor/psr/cache/composer.json");
      for (const command of stack.setup) await run(command);
      // CLI がテストの直前にするのと同じく、DB を空に戻す
      await sandbox.resetServices();
      assert.equal(hasTable(), "f", "作り直すと空に戻る");
      await run(stack.test);
      assert.equal(hasTable(), "t", "空の DB にも Migrator がテーブルを作る");
      await sandbox.assertServicesRunning();
      assert.deepEqual(warnings, [], "断られた通信が無い");
    } finally {
      await sandbox.remove();
    }
  });

  for (const name of ["nestjs-prisma", "nextjs-prisma"]) {
    it(`${name}: 小さなアプリの setup、テスト、lint、依存の追加、確認の要るマイグレーションの作成が、PostgreSQL につないで制限の中で通る`, { timeout: 540_000 }, async () => {
      const root = mkdtempSync(join(tmpdir(), "examples-real-"));
      const stacksDir = join(root, "stacks");
      cpSync(fileURLToPath(new URL(`../../../../examples/stacks/${name}`, import.meta.url)), join(stacksDir, name), { recursive: true });
      const loaded = loadStack(stacksDir, name);
      assert.ok(loaded.ok, loaded.ok ? "" : loaded.errors.join("\n"));
      const { stack } = loaded;
      assert.ok(stack.lint, "lint がある");

      const workdir = join(root, "work");
      // 手元で試して残った依存や生成物は持ち込まない
      cpSync(fileURLToPath(new URL(name, import.meta.url)), workdir, {
        recursive: true,
        filter: (path) => !/\/(node_modules|dist|\.next|generated)$/.test(path),
      });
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
      const db = `snpa-svc-${runKey(req.outputDir)}-db`;
      const query = (sql: string) => sh("docker", ["exec", "-e", "PGPASSWORD=test", db, "psql", "-h", "127.0.0.1", "-U", "test", "-d", "test", "-tAc", sql]);
      const hasTable = () => query("SELECT to_regclass('public.notes') IS NOT NULL");

      const warnings: string[] = [];
      const sandbox = await Sandbox.start({ req, stack, auth: "CLAUDE_CODE_OAUTH_TOKEN", signal: new AbortController().signal, onLine: () => {}, log: () => {}, warn: (m) => warnings.push(m) });
      const run = async (command: string) => {
        const r = await sandbox.exec(command, { timeoutMs: 180_000 });
        assert.equal(r.code, 0, `${command}\n${r.tail}`);
      };
      try {
        await run("claude --version");
        for (const command of stack.setup) await run(command);
        await run(stack.test);
        assert.equal(hasTable(), "t", "マイグレーションが、PostgreSQL のサービスにテーブルを作る");
        assert.notEqual(query("SELECT count(*) FROM notes"), "0", "テストはサービスの DB に書く");
        await run(stack.lint!);
        // 実装中の Claude と同じように依存を足し、setup からやり直す
        await run("npm install is-odd@3.0.1");
        for (const command of stack.setup) await run(command);
        // 行が残った DB に一意制約を足すと、migrate dev は確認を求めて失敗する。規約に書いた代わりの手順で作る
        const schema = join(workdir, "prisma/schema.prisma");
        const before = readFileSync(schema, "utf8");
        writeFileSync(schema, before.replace(/^  body String$/m, "  body String @unique"));
        assert.notEqual(readFileSync(schema, "utf8"), before, "スキーマを変えた");
        await run(
          "npx prisma migrate deploy && dir=prisma/migrations/$(date -u +%Y%m%d%H%M%S)_add_unique && mkdir $dir && " +
            "npx prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --script --output $dir/migration.sql",
        );
        // CLI がテストの直前にするのと同じく、DB を空に戻す
        await sandbox.resetServices();
        assert.equal(hasTable(), "f", "作り直すと空に戻る");
        await run(stack.test);
        assert.equal(hasTable(), "t", "空の DB にもマイグレーションを適用できる");
        assert.equal(query("SELECT indisunique FROM pg_index WHERE indexrelid = to_regclass('public.notes_body_key')"), "t", "代わりの手順で作ったマイグレーションも適用される");
        await sandbox.assertServicesRunning();
        assert.deepEqual(warnings, [], "断られた通信が無い");
      } finally {
        await sandbox.remove();
      }
    });
  }
});
