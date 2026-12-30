import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BUNDLED_STACKS_DIR, listStacks, loadStack } from "../src/stack.js";

/* 写して使うサンプルのスタック（examples/stacks/）。イメージをビルドして動かすのは test/stacks/examples.test.ts */

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const BIN = fileURLToPath(new URL("../bin/snpa.mjs", import.meta.url));
const NAME = "php-cakephp-postgres";
const SAMPLE_PATH = `examples/stacks/${NAME}`;
const SAMPLE = resolve(ROOT, SAMPLE_PATH);
const read = (path: string) => readFileSync(resolve(ROOT, path), "utf8");

/** README の手順と同じく、利用者の置き場に写す */
function copied() {
  const home = mkdtempSync(join(tmpdir(), "examples-"));
  const stacksDir = join(home, ".snpa", "stacks");
  cpSync(SAMPLE, join(stacksDir, NAME), { recursive: true });
  return { home, stacksDir };
}
function load(stacksDir: string | undefined, name: string) {
  const r = loadStack(stacksDir, name);
  assert.ok(r.ok, r.ok ? "" : r.errors.join("\n"));
  return r;
}
const cli = (home: string, ...args: string[]) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd: tmpdir(), encoding: "utf8", env: { ...process.env, HOME: home } });
  return { code: r.status, out: r.stdout + r.stderr };
};
/** 見出しから、同じか上の階層の次の見出しまで */
function section(path: string, title: string): string {
  const lines = read(path).split("\n");
  // コードブロックの中の `# ` は、見出しではなくコメント
  let fenced = false;
  const levels = lines.map((l) => {
    if (l.startsWith("```")) fenced = !fenced;
    return fenced ? undefined : /^(#+) /.exec(l)?.[1]!.length;
  });
  const start = lines.findIndex((l, i) => levels[i] !== undefined && l.replace(/^#+ /, "") === title);
  assert.ok(start >= 0, `${path} に「${title}」がある`);
  const end = levels.findIndex((level, i) => i > start && level !== undefined && level <= levels[start]!);
  return lines.slice(start, end < 0 ? undefined : end).join("\n");
}

describe("CakePHP + PostgreSQL のサンプルのスタック", () => {
  it("Dockerfile、stack.yaml、conventions.md が置いてある", () => {
    assert.deepEqual(readdirSync(SAMPLE).sort(), ["Dockerfile", "conventions.md", "stack.yaml"]);
  });

  it("Dockerfile は PHP 8.4 に git、unzip、Composer、intl、pdo_pgsql を足す", () => {
    const dockerfile = read(`${SAMPLE_PATH}/Dockerfile`).replace(/^\s*#.*$/gm, "");
    assert.match(dockerfile, /^FROM php:8\.4[-\s.]/m);
    for (const word of [/\bgit\b/, /\bunzip\b/, /COPY --from=composer\S* \S*composer/, /docker-php-ext-install[^\n]*(\\\n[^\n]*)*\bintl\b/, /\bpdo_pgsql\b/]) {
      assert.match(dockerfile, word);
    }
  });

  it("利用者の置き場に写すと、php-composer を継承して PostgreSQL につなぐ定義になる", () => {
    const { stack, source, origins } = load(copied().stacksDir, NAME);
    const base = load(undefined, "php-composer").stack;
    assert.equal(source.base?.name, "php-composer");
    assert.equal(stack.image, "my-cakephp:8.4");
    assert.equal(stack.lint, "composer cs-check");
    assert.deepEqual(stack.env, { ...base.env, DATABASE_TEST_URL: "postgres://test:test@db/test?encoding=utf8&cacheMetadata=false" });
    assert.deepEqual(Object.keys(stack.services), ["db"]);
    const { image, env, ready } = stack.services.db!;
    assert.deepEqual({ image, env, ready }, {
      image: "postgres:16-alpine",
      env: { POSTGRES_USER: "test", POSTGRES_PASSWORD: "test", POSTGRES_DB: "test" },
      ready: "pg_isready -h 127.0.0.1 -U test",
    });
    for (const key of ["setup", "test", "depDirs", "lockfiles", "allowHosts"] as const) {
      assert.deepEqual(stack[key], base[key], `${key} は継承する`);
      assert.equal(origins[key], "base", `${key} は書かない`);
    }
    assert.equal(origins.conventions, "own");
  });

  it("写した後の snpa stacks validate が通る", () => {
    const r = cli(copied().home, "stacks", "validate", NAME);
    assert.equal(r.code, 0, r.out);
  });

  it("規約は、php-composer の内容を残して、マイグレーション、DB、app_local.php の決まりを足す", () => {
    const own = read(`${SAMPLE_PATH}/conventions.md`);
    for (const line of read("stacks/php-composer/conventions.md").split("\n").filter((l) => l.startsWith("- "))) {
      assert.ok(own.includes(line), `元の規約を写す: ${line}`);
    }
    assert.match(own, /config\/Migrations/);
    assert.match(own, /書き換えない/);
    assert.match(own, /空に戻る/);
    assert.match(own, /tests\/bootstrap\.php.*Migrator/);
    assert.match(own, /config\/app_local\.php.*コミットしない/);
  });

  it("同梱のスタックには加えない", () => {
    assert.deepEqual(listStacks(BUNDLED_STACKS_DIR).map((s) => s.name), ["node-npm", "node-pnpm", "php-composer"]);
    const list = cli(mkdtempSync(join(tmpdir(), "home-")), "stacks", "list");
    assert.equal(list.code, 0, list.out);
    assert.ok(!list.out.includes(NAME), list.out);
  });

  it("container.md と services.md から案内し、使い方と前提を書く", () => {
    const container = section("docs/container.md", "PHP の版と拡張");
    const services = read("docs/services.md");
    assert.ok(container.includes(SAMPLE_PATH), "docs/container.md「PHP の版と拡張」から案内する");
    assert.ok(services.includes(SAMPLE_PATH), "docs/services.md から案内する");
    const docs = `${container}\n${services}`;
    for (const text of [
      `docker build -t my-cakephp:8.4 ${SAMPLE_PATH}`,
      `snpa stacks validate ${NAME}`,
      "cs-check",
      "DATABASE_TEST_URL",
      "Installer::postInstall",
      "tests/bootstrap.php",
      "Migrator",
    ]) {
      assert.ok(docs.includes(text), `使い方と前提に書く: ${text}`);
    }
  });

  it("cli-spec.md「同梱のスタック」に、サンプルの場所と、同梱しない理由を書く", () => {
    const text = section("docs/cli-spec.md", "同梱のスタック");
    assert.ok(text.includes(SAMPLE_PATH));
    assert.match(text, /同梱しない/);
    assert.match(text, /ビルド/);
  });
});
