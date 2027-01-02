import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BUNDLED_STACKS_DIR, listStacks, loadStack } from "../src/stack.js";

/* 写して使うサンプルのスタック（examples/stacks/）。イメージをビルドして動かすのは test/stacks/examples-*.test.ts */

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const BIN = fileURLToPath(new URL("../bin/snpa.mjs", import.meta.url));
const NAME = "php-cakephp-postgres";
const SAMPLE_PATH = `examples/stacks/${NAME}`;
const SAMPLE = resolve(ROOT, SAMPLE_PATH);
const read = (path: string) => readFileSync(resolve(ROOT, path), "utf8");
const JAPANESE = /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}\u3000-\u303F\uFF00-\uFFEF]/u;
const japaneseLines = (path: string) => read(path).split("\n").filter((l) => JAPANESE.test(l));
/** 規約の 1 行が、patterns をすべて満たす */
function assertRule(text: string, ...patterns: RegExp[]) {
  assert.ok(text.split("\n").some((line) => patterns.every((p) => p.test(line))), `規約に書く: ${patterns.join(" ")}`);
}
const NEVER = /\b(not|never)\b|n't\b/i;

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
    assertRule(own, /migration/i, NEVER, /rewrite|edit|modify|change/i);
    assertRule(own, /\b(DB|database)\b/i, /\b(empty|emptied|wiped|cleared)\b/i);
    assertRule(own, /tests\/bootstrap\.php/, /Migrator/);
    assertRule(own, /config\/app_local\.php/, NEVER, /commit/i);
  });

  it("stack.yaml と conventions.md に日本語が無い", () => {
    for (const file of ["stack.yaml", "conventions.md"]) assert.deepEqual(japaneseLines(`${SAMPLE_PATH}/${file}`), [], file);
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

const PRISMA = [
  {
    name: "nestjs-prisma",
    test: "npx prisma generate && npx prisma migrate deploy && npm test && npm run test:e2e",
    env: {},
  },
  {
    name: "nextjs-prisma",
    test: "npx prisma generate && npx prisma migrate deploy && npm test",
    env: { NEXT_TELEMETRY_DISABLED: "1" },
  },
];

for (const sample of PRISMA) {
  const path = `examples/stacks/${sample.name}`;
  const dir = resolve(ROOT, path);
  const copy = () => {
    const home = mkdtempSync(join(tmpdir(), "examples-"));
    const stacksDir = join(home, ".snpa", "stacks");
    cpSync(dir, join(stacksDir, sample.name), { recursive: true });
    return { home, stacksDir };
  };

  describe(`${sample.name} のサンプルのスタック`, () => {
    it("stack.yaml と conventions.md だけが置いてある（Dockerfile は要らない）", () => {
      assert.deepEqual(readdirSync(dir).sort(), ["conventions.md", "stack.yaml"]);
    });

    it("利用者の置き場に写すと、node-npm を継承して Prisma と PostgreSQL を使う定義になる", () => {
      const { stack, source, origins } = load(copy().stacksDir, sample.name);
      const base = load(undefined, "node-npm").stack;
      assert.equal(source.base?.name, "node-npm");
      assert.equal(stack.image, "node:22-bookworm");
      assert.equal(stack.test, sample.test);
      assert.deepEqual([...stack.allowHosts].sort(), ["binaries.prisma.sh", "registry.npmjs.org"]);
      assert.deepEqual(stack.env, {
        ...base.env,
        DATABASE_URL: "postgresql://test:test@db:5432/test",
        CHECKPOINT_DISABLE: "1",
        ...sample.env,
      });
      assert.deepEqual(Object.keys(stack.services), ["db"]);
      const { image, env, ready } = stack.services.db!;
      assert.deepEqual({ image, env, ready }, {
        image: "postgres:16-alpine",
        env: { POSTGRES_USER: "test", POSTGRES_PASSWORD: "test", POSTGRES_DB: "test" },
        ready: "pg_isready -h 127.0.0.1 -U test",
      });
      for (const key of ["image", "setup", "lint", "depDirs", "lockfiles"] as const) {
        assert.deepEqual(stack[key], base[key], `${key} は継承する`);
        assert.equal(origins[key], "base", `${key} は書かない`);
      }
      assert.equal(origins.conventions, "own");
    });

    it("写した後の snpa stacks validate が通る", () => {
      const r = cli(copy().home, "stacks", "validate", sample.name);
      assert.equal(r.code, 0, r.out);
    });

    it("AI による破壊的な操作を止める Prisma の仕組みを外さない", () => {
      for (const file of ["stack.yaml", "conventions.md"]) {
        assert.doesNotMatch(read(`${path}/${file}`), /PRISMA_USER_CONSENT_FOR_DANGEROUS_AI_ACTION["']?\s*[:=]/);
      }
    });

    it("規約は、node-npm の内容を残して、マイグレーション、生成物、DB の決まりを足す", () => {
      const own = read(`${path}/conventions.md`);
      for (const line of read("stacks/node-npm/conventions.md").split("\n").filter((l) => l.startsWith("- "))) {
        assert.ok(own.includes(line), `元の規約を写す: ${line}`);
      }
      assert.match(own, /npx prisma migrate dev --name/);
      assertRule(own, /existing|applied/i, /migration/i, NEVER, /rewrite|edit|modify|change/i);
      assertRule(own, /\byou(r|rself)?\b/i, /\b(neither|not|never)\b/i, /edit|modify|change/i, /delete|remove/i, /new migration/i);
      assert.ok(own.includes("npx prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --script"), "migrate dev が確認を求めて失敗するときの、代わりの手順を書く");
      assertRule(own, /client/i, NEVER, /commit/i);
      assertRule(own, /\b(DB|database)\b/i, /\b(empty|emptied|wiped|cleared)\b/i, /test/i);
      assertRule(own, /prisma migrate reset/, NEVER, /\b(use|run)\b/i);
    });

    it("stack.yaml と conventions.md に日本語が無い", () => {
      for (const file of ["stack.yaml", "conventions.md"]) assert.deepEqual(japaneseLines(`${path}/${file}`), [], file);
    });

    it("同梱のスタックには加えない", () => {
      assert.ok(!listStacks(BUNDLED_STACKS_DIR).some((s) => s.name === sample.name));
    });

    it("検証用のアプリは Prisma を 7 に固定し、ロックファイルを置く", () => {
      const app = `packages/sandbox/test/stacks/${sample.name}`;
      const pkg = JSON.parse(read(`${app}/package.json`)) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
      const lock = JSON.parse(read(`${app}/package-lock.json`)) as { packages: Record<string, { version: string }> };
      const deps = { ...pkg.dependencies, ...pkg.devDependencies };
      for (const name of ["prisma", "@prisma/client", "@prisma/adapter-pg"]) {
        assert.match(deps[name] ?? "", /^7\.\d+\.\d+$/, `${name} は版を固定する`);
        assert.equal(lock.packages[`node_modules/${name}`]?.version, deps[name], name);
      }
    });

    it("検証用のアプリは、Prisma 7 が指定する脆弱な版の依存を、overrides で修正版に替える", () => {
      const app = `packages/sandbox/test/stacks/${sample.name}`;
      const { overrides = {} } = JSON.parse(read(`${app}/package.json`)) as { overrides?: Record<string, string> };
      const lock = JSON.parse(read(`${app}/package-lock.json`)) as { packages: Record<string, { version: string }> };
      for (const name of ["mysql2", "effect"]) {
        const locked = Object.entries(lock.packages).filter(([path]) => path.endsWith(`node_modules/${name}`)).map(([, p]) => p.version);
        assert.ok(overrides[name], `${name} の版を指定する`);
        assert.deepEqual(locked, [overrides[name]], name);
      }
    });
  });
}

describe("Prisma のサンプルの案内と注意", () => {
  it("nextjs-prisma は、next/font/google を使う build に要る宛先を、許可せずコメントに書く", () => {
    const comments = read("examples/stacks/nextjs-prisma/stack.yaml").split("\n").flatMap((l) => (l.includes("#") ? [l.slice(l.indexOf("#"))] : [])).join("\n");
    for (const text of ["next/font/google", "fonts.googleapis.com", "fonts.gstatic.com"]) {
      assert.ok(comments.includes(text), `コメントに書く: ${text}`);
    }
  });

  for (const doc of ["docs/services.md", "docs/egress.md"]) {
    it(`${doc} から 2 つのサンプルを案内する`, () => {
      for (const { name } of PRISMA) assert.ok(read(doc).includes(`examples/stacks/${name}`), name);
    });
  }

  it("文書に、サンプルの前提を書く", () => {
    const docs = `${read("docs/services.md")}\n${read("docs/egress.md")}`;
    for (const text of ["Prisma 7", "prisma.config.ts", "datasource.url", "アダプター", "DATABASE_URL", "Prisma 6", "Prisma 8", "test:e2e", "create-next-app", "extends: node-pnpm"]) {
      assert.ok(docs.includes(text), `前提に書く: ${text}`);
    }
  });

  it("文書に、通信先ごとの扱いの表を書く", () => {
    const rows = `${read("docs/services.md")}\n${read("docs/egress.md")}`.split("\n").filter((l) => l.startsWith("|"));
    const row = (host: string) => rows.find((l) => l.split("|")[1]!.includes(host)) ?? "";
    assert.match(row("binaries.prisma.sh"), /\|\s*許可する/);
    assert.match(row("checkpoint.prisma.io"), /許可しない/);
    assert.match(row("telemetry.nextjs.org"), /許可しない/);
  });
});
