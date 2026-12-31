import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { BUNDLED_STACKS_DIR, formatStack, listStacks, loadStack, originLabel, resolveStack } from "../src/stack.js";

const BIN = resolve(dirname(fileURLToPath(import.meta.url)), "../bin/snpa.mjs");
const MINIMAL = "image: node:22\ntest: pnpm test\n";

function stacks(defs: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "stacks-"));
  for (const [name, yaml] of Object.entries(defs)) {
    mkdirSync(join(dir, name));
    writeFileSync(join(dir, name, "stack.yaml"), yaml);
  }
  return dir;
}
function errorsOf(dir: string, name = "a"): string {
  const r = loadStack(dir, name);
  assert.equal(r.ok, false);
  return r.ok ? "" : r.errors.join("\n");
}
/** 実際の ~/.snpa/stacks に左右されないようにする */
const cliIn = (home: string, ...args: string[]) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd: tmpdir(), encoding: "utf8", env: { ...process.env, HOME: home } });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
const EMPTY_HOME = mkdtempSync(join(tmpdir(), "home-"));
const cli = (...args: string[]) => cliIn(EMPTY_HOME, ...args);

/** サービスの上限の既定値 */
const SERVICE = { memory: "2g", pids: 512 };

describe("loadStack", () => {
  it("同梱のスタックはすべて正しい", () => {
    const sources = listStacks(BUNDLED_STACKS_DIR);
    assert.ok(sources.some((s) => s.name === "node-pnpm"));
    for (const s of sources) {
      assert.equal(originLabel(s), "同梱", "同梱の置き場を指定しても、上書きとは扱わない");
      assert.equal(loadStack(BUNDLED_STACKS_DIR, s.name).ok, true, s.name);
    }
  });

  it("省略した項目に既定値を入れる", () => {
    const dir = stacks({ a: MINIMAL });
    assert.deepEqual(loadStack(dir, "a"), {
      ok: true,
      source: { name: "a", dir: join(dir, "a"), origin: "user", overrides: false },
      stack: { image: "node:22", test: "pnpm test", setup: [], depDirs: [], lockfiles: [], allowHosts: [], env: {}, limits: { memory: "4g", pids: 2048 }, services: {}, prompts: {}, reviewPoints: [], registries: [], composerAuth: [] },
      files: {},
      origins: { image: "own", test: "own" },
    });
  });

  for (const [name, yaml, expected] of [
    ["必須項目が無い", "image: node:22\n", /^test: /],
    ["空のファイル", "", /^\(全体\): /],
    ["知らない項目", `${MINIMAL}depDir: [node_modules]\n`, /depDir/],
    ["知らないフェーズ", `${MINIMAL}prompts: { finalize: p.md }\n`, /^prompts: .*finalize/],
    ["YAML の誤り", "image: [\n", /stack\.yaml を読めません/],
    ["depDirs が親を指す", `${MINIMAL}depDirs: ["packages/../../x"]\n`, /^depDirs\.0: /],
    ["depDirs が clone 全体", `${MINIMAL}depDirs: ["."]\n`, /^depDirs\.0: /],
    ["depDirs が絶対パス", `${MINIMAL}depDirs: ["/etc"]\n`, /^depDirs\.0: /],
    ["depDirs の末尾に *", `${MINIMAL}depDirs: ["packages/*"]\n`, /^depDirs\.0: /],
    ["depDirs に **", `${MINIMAL}depDirs: ["**/node_modules"]\n`, /^depDirs\.0: /],
    ["depDirs が .git", `${MINIMAL}depDirs: [".git/hooks"]\n`, /^depDirs\.0: /],
    ["env でトークンを渡す", `${MINIMAL}env: { CLAUDE_CODE_OAUTH_TOKEN: x }\n`, /^env\.CLAUDE_CODE_OAUTH_TOKEN: この環境変数は指定できません$/],
    ["env で API キーを渡す", `${MINIMAL}env: { ANTHROPIC_API_KEY: x }\n`, /^env\.ANTHROPIC_API_KEY: /],
    ...["GITHUB_TOKEN", "GH_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "COPILOT_GITHUB_TOKEN"].flatMap((k) => [
      [`env で ${k} を渡す`, `${MINIMAL}env: { ${k}: x }\n`, new RegExp(`^env\\.${k}: この環境変数は指定できません$`)] as const,
      [`サービスの env で ${k} を渡す`, `${MINIMAL}services: { db: { image: x, ready: x, env: { ${k}: x } } }\n`, new RegExp(`^services\\.db\\.env\\.${k}: この環境変数`)] as const,
    ]),
    ["env で出口を変える", `${MINIMAL}env: { https_proxy: x }\n`, /^env\.https_proxy: /],
    ...["https://a.example", "a.example:443", "*.a.example", "localhost", "10.0.0.1", "0x7f.1", "[::1]", "a..example", "a.example."].map(
      (h) => [`allowHosts が ${h}`, `${MINIMAL}allowHosts: ["${h}"]\n`, /^allowHosts\.0: /] as const,
    ),
    ["サービスに image が無い", `${MINIMAL}services: { db: { ready: x } }\n`, /^services\.db\.image: /],
    ["サービスに ready が無い", `${MINIMAL}services: { db: { image: x } }\n`, /^services\.db\.ready: /],
    ["サービスの知らない項目", `${MINIMAL}services: { db: { image: x, ready: x, ports: ["3306:3306"] } }\n`, /^services\.db: .*ports/],
    ["サービスの env でトークンを渡す", `${MINIMAL}services: { db: { image: x, ready: x, env: { ANTHROPIC_API_KEY: x } } }\n`, /^services\.db\.env\.ANTHROPIC_API_KEY: この環境変数/],
    ["extends なしでサービスが null", `${MINIMAL}services: { db: null }\n`, /^services\.db: /],
    ...["DB", "1db", "my_db", "a.b", "db-", "x".repeat(64)].map((n) => [`サービス名が ${n}`, `${MINIMAL}services: { ${n}: { image: x, ready: x } }\n`, /^services\..+: サービス名は/] as const),
    ...["localhost", "claude-proxy", "egress-proxy"].map((n) => [`サービス名が ${n}`, `${MINIMAL}services: { ${n}: { image: x, ready: x } }\n`, /^services\..+: この名前は CLI が使う/] as const),
    ...["4", "4gb", "0g", "1.5g", "-1g", "32m", "4 g"].map((m) => [`limits.memory が ${m}`, `${MINIMAL}limits: { memory: "${m}" }\n`, /^limits\.memory: /] as const),
    ...["0", "-1", "1.5", "10", '"many"'].map((n) => [`limits.pids が ${n}`, `${MINIMAL}limits: { pids: ${n} }\n`, /^limits\.pids: /] as const),
    ["limits の知らない項目", `${MINIMAL}limits: { cpus: 2 }\n`, /^limits: .*cpus/],
    ["サービスの limits", `${MINIMAL}services: { db: { image: x, ready: x, limits: { memory: 1 } } }\n`, /^services\.db\.limits\.memory: /],
    ["参照先のファイルが無い", `${MINIMAL}prompts: { review: r.md }\nconventions: c.md\n`, /prompts\.review: ファイルがありません.*\nconventions: ファイルがありません/],
  ] as const) {
    it(`不正: ${name}`, () => assert.match(errorsOf(stacks({ a: yaml })), expected));
  }

  it("services: env は省略でき、名前は 63 文字まで使える", () => {
    const long = "x".repeat(63);
    const r = loadStack(stacks({ a: `${MINIMAL}services:\n  my-db2: { image: "mysql:8.4", ready: ping, env: { MYSQL_USER: test } }\n  ${long}: { image: x, ready: x }\n` }), "a");
    assert.deepEqual(r.ok && r.stack.services, { "my-db2": { image: "mysql:8.4", ready: "ping", env: { MYSQL_USER: "test" }, limits: SERVICE }, [long]: { image: "x", ready: "x", env: {}, limits: SERVICE } });
  });

  it("limits: 省略した値は既定値になる", () => {
    const limits = (yaml: string) => {
      const r = loadStack(stacks({ a: MINIMAL + yaml }), "a");
      assert.ok(r.ok);
      return r.stack;
    };
    assert.deepEqual(limits("").limits, { memory: "4g", pids: 2048 });
    assert.deepEqual(limits("limits: { memory: 12G }\n").limits, { memory: "12g", pids: 2048 });
    assert.deepEqual(limits("services: { db: { image: x, ready: x, limits: { pids: 1000 } } }\n").services.db!.limits, { memory: "2g", pids: 1000 });
  });

  it("ディレクトリの外のファイルを、シンボリックリンクでも参照させない", () => {
    const dir = stacks({ a: `${MINIMAL}conventions: c.md\n` });
    writeFileSync(join(dir, "outside.md"), "x");
    symlinkSync(join(dir, "outside.md"), join(dir, "a", "c.md"));
    assert.match(errorsOf(dir), /外を指しています/);
  });

  it("スタック名で stacks の外を指せない", () => {
    const dir = stacks({ a: MINIMAL });
    for (const name of ["../a", "..", "", "a/b", "/a"]) assert.match(errorsOf(join(dir, "a"), name), /スタック名が不正/);
  });
});

describe("利用者の置き場と同梱", () => {
  const find = (dir: string, name: string) => listStacks(dir).find((s) => s.name === name);

  it("利用者だけにあるもの、同梱だけにあるものの、どちらも使える", () => {
    const dir = stacks({ a: MINIMAL });
    assert.equal(find(dir, "a")!.origin, "user");
    const r = loadStack(dir, "node-pnpm");
    assert.deepEqual([r.ok, r.source], [true, { name: "node-pnpm", dir: join(BUNDLED_STACKS_DIR, "node-pnpm"), origin: "bundled", overrides: false }]);
  });

  it("同名なら利用者のものを使い、参照するファイルもそこから読む", () => {
    const dir = stacks({ "node-pnpm": `${MINIMAL}conventions: mine.md\n` });
    assert.match(errorsOf(dir, "node-pnpm"), /conventions: ファイルがありません/);
    writeFileSync(join(dir, "node-pnpm", "mine.md"), "x");
    const r = loadStack(dir, "node-pnpm");
    assert.deepEqual([r.ok, r.source], [true, { name: "node-pnpm", dir: join(dir, "node-pnpm"), origin: "user", overrides: true }]);
    assert.equal(listStacks(dir).filter((s) => s.name === "node-pnpm").length, 1);
  });

  it("利用者側の同名が使えなければ、同梱に切り替えずエラーにする", () => {
    assert.match(errorsOf(stacks({ "node-pnpm": "image: x\n" }), "node-pnpm"), /^test: /);
    const empty = stacks();
    mkdirSync(join(empty, "node-pnpm"));
    assert.match(errorsOf(empty, "node-pnpm"), /stack\.yaml を読めません/);
    const broken = stacks();
    symlinkSync(join(broken, "none"), join(broken, "node-pnpm"));
    assert.match(errorsOf(broken, "node-pnpm"), /stack\.yaml を読めません/);
  });

  it("どちらにも無ければ、探した場所を示す", () => {
    const dir = stacks();
    const message = errorsOf(dir, "none");
    assert.ok(message.includes(dir) && message.includes(BUNDLED_STACKS_DIR), message);
  });

  it("指定した置き場が無ければ、同梱にある名前でもエラーにする", () => {
    assert.match(errorsOf(join(stacks(), "none"), "node-pnpm"), /スタック定義の場所を読めません/);
    assert.match(errorsOf("", "node-pnpm"), /スタック定義の場所を読めません/); // 未設定の変数を渡したとき
  });
});

describe("継承（extends）", () => {
  const BASE = join(BUNDLED_STACKS_DIR, "node-pnpm");
  const load = (dir: string, name = "a") => {
    const r = loadStack(dir, name);
    assert.ok(r.ok, r.ok ? "" : r.errors.join("\n"));
    return r;
  };
  const base = load(stacks(), "node-pnpm").stack;

  it("書いた項目だけを変え、省略した項目は、既定値ではなく継承元の値にする", () => {
    const dir = stacks({ a: "extends: node-pnpm\ntest: pnpm test:unit\n" });
    const r = load(dir);
    assert.deepEqual(r.stack, { ...base, test: "pnpm test:unit" });
    assert.deepEqual(r.source, { name: "a", dir: join(dir, "a"), origin: "user", overrides: false, base: { name: "node-pnpm", dir: BASE } });
    assert.equal(originLabel(r.source), "利用者（node-pnpm を継承）");
    assert.deepEqual([r.origins.test, r.origins.image, r.origins["env.CI"]], ["own", "base", "base"]);
  });

  it("extends だけなら、継承元と同じになる", () => {
    assert.deepEqual(load(stacks({ a: "extends: node-pnpm\n" })).stack, base);
  });

  it("配列は結合せずに置き換え、env はキー単位で上書きする", () => {
    const { stack } = load(stacks({ a: "extends: node-pnpm\nallowHosts: [a.example]\nsetup: []\nenv: { CI: \"1\", MINE: x }\n" }));
    assert.deepEqual([stack.allowHosts, stack.setup], [["a.example"], []]);
    assert.deepEqual(stack.env, { ...base.env, CI: "1", MINE: "x" });
  });

  it("null で外せる", () => {
    const { stack, files, origins } = load(stacks({ a: "extends: node-pnpm\nlint: null\nconventions:\nenv: { NODE_OPTIONS: null }\nprompts: { review: null }\n" }));
    assert.deepEqual([stack.lint, stack.conventions, files, origins.lint], [undefined, undefined, {}, "removed"]);
    assert.deepEqual(stack.env, Object.fromEntries(Object.entries(base.env).filter(([k]) => k !== "NODE_OPTIONS")));
    assert.deepEqual(stack.prompts, {});
  });

  it("limits はキー単位で上書きし、null で既定値に戻る", () => {
    const r = load(stacks({ a: "extends: node-pnpm\nlimits: { memory: 8g }\n" }));
    assert.deepEqual(r.stack, { ...base, limits: { memory: "8g", pids: 2048 } });
    const shown = formatStack(r).split("\n");
    for (const line of ["limits:", "  memory: 8g # 利用者", "  pids: 2048 # 既定値"]) assert.ok(shown.includes(line), `${line}\n---\n${shown.join("\n")}`);
    assert.deepEqual(load(stacks({ a: "extends: node-pnpm\nlimits: { memory: null, pids: 4096 }\n" })).stack.limits, { memory: "4g", pids: 4096 });
  });

  it("services を足せる", () => {
    const r = load(stacks({ a: "extends: node-pnpm\nservices: { db: { image: x, ready: y } }\n" }));
    assert.deepEqual(r.stack, { ...base, services: { db: { image: "x", ready: "y", env: {}, limits: SERVICE } } });
    assert.equal(r.origins["services.db"], "own");
  });

  it("services はサービス名ごとに丸ごと置き換え、null で外し、書かなかったものは残す", () => {
    // 同梱のスタックに services が無いので、重ねる処理を直接呼ぶ
    const dir = stacks({ a: "" });
    const source = { name: "a", dir: join(dir, "a"), origin: "user", overrides: false, base: { name: "b", dir } } as const;
    const inherited = {
      image: "i", test: "t",
      services: { db: { image: "mysql:8.4", ready: "m", env: { MYSQL_USER: "u" } }, redis: { image: "redis:7", ready: "r" }, mail: { image: "mail", ready: "m" } },
    };
    const r = resolveStack(source, { services: { db: { image: "postgres:16", ready: "p" }, redis: null } }, inherited);
    assert.ok(r.ok);
    assert.deepEqual(r.stack.services, { db: { image: "postgres:16", ready: "p", env: {}, limits: SERVICE }, mail: { image: "mail", ready: "m", env: {}, limits: SERVICE } });
    assert.deepEqual([r.origins["services.db"], r.origins["services.redis"], r.origins["services.mail"]], ["own", "removed", "base"]);
    const shown = formatStack(r);
    assert.deepEqual(parse(shown), r.stack);
    for (const line of ["services:", "  db: # 利用者", "    image: postgres:16", "  mail: # 継承元", "  # redis: 利用者が外した"]) assert.ok(shown.split("\n").includes(line), `${line}\n---\n${shown}`);
  });

  it("参照するファイルは、書いた側のディレクトリから読む", () => {
    const dir = stacks({ a: "extends: node-pnpm\nprompts: { review: r.md }\n", b: "extends: node-pnpm\nconventions: conventions.md\n" });
    assert.match(errorsOf(dir), /^prompts\.review: ファイルがありません: r\.md$/);
    writeFileSync(join(dir, "a", "r.md"), "x");
    assert.deepEqual(load(dir).files, { conventions: join(BASE, "conventions.md"), "prompts.review": join(dir, "a", "r.md") });
    // 継承元と同じファイル名でも、利用者が書いたなら利用者のものを探す
    assert.match(errorsOf(dir, "b"), /^conventions: ファイルがありません/);
  });

  it("同名の同梱のスタックを継承できる。別のスタックからの継承は、上書きされていても同梱を指す", () => {
    const dir = stacks({ "node-pnpm": "extends: node-pnpm\ntest: mine\n", a: "extends: node-pnpm\n" });
    const r = load(dir, "node-pnpm");
    assert.deepEqual([r.stack.test, r.stack.image], ["mine", base.image]);
    assert.equal(originLabel(r.source), "利用者（同梱を上書き、node-pnpm を継承）");
    assert.equal(load(dir).stack.test, base.test);
  });

  for (const [name, yaml, expected] of [
    ["継承元が無い", "extends: none\n", /^extends: 継承元がありません: none（.*node-pnpm/],
    ["利用者のスタックを指す", "extends: b\n", /^extends: 利用者のスタックは継承できません: b（.*node-pnpm/],
    ["置き場の外を指す", "extends: ../node-pnpm\n", /^extends: 継承元がありません/],
    ["extends が空", "extends:\n", /^extends: /],
    ["必須の項目は外せない", "extends: node-pnpm\ntest: null\n", /^test: /],
    ["配列は null にできない", "extends: node-pnpm\nsetup: null\n", /^setup: /],
    ["知らない項目", "extends: node-pnpm\ndepDir: [x]\n", /depDir/],
    ["指定できない環境変数", "extends: node-pnpm\nenv: { ANTHROPIC_API_KEY: null }\n", /^env\.ANTHROPIC_API_KEY: /],
    ["サービスの項目は null にできない", "extends: node-pnpm\nservices: { db: { image: x, ready: null } }\n", /^services\.db\.ready: /],
    ["サービスの一部だけを書く", "extends: node-pnpm\nservices: { db: { image: x } }\n", /^services\.db\.ready: /],
    ["extends なしで null", `${MINIMAL}lint: null\n`, /^lint: /],
  ] as const) {
    it(`不正: ${name}`, () => assert.match(errorsOf(stacks({ a: yaml, b: MINIMAL })), expected));
  }

  it("formatStack: YAML として読むと継承後の定義になる", () => {
    const tricky = { "multi line": `extends: node-pnpm\nsetup: ["a # b", "x\\ny\\n\\nz", "${"long ".repeat(40)}"]\nenv: { CI: "a\\nb", MINE: "# x" }\nlint: null\n`, services: `${MINIMAL}services: { db: { image: x, ready: "a # b\\nc", env: { A: "x\\n\\ny" } } }\n`, minimal: MINIMAL, "no env": `${MINIMAL}env: {}\n` };
    for (const [name, yaml] of Object.entries(tricky)) {
      const r = load(stacks({ a: yaml }));
      assert.deepEqual(parse(formatStack(r)), r.stack, name);
    }
  });
});

describe("snpa stacks（実プロセス）", () => {
  const mixed = stacks({ good: MINIMAL, bad: "image: x\n" });

  it("list: どこから起動しても同梱のスタックを表示する", () => {
    const r = cli("stacks", "list");
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /^node-pnpm\tnode:22\S*\t同梱$/m);
  });

  it("list: 指定が無ければ ~/.snpa/stacks も見て、出所を表示する", () => {
    const home = mkdtempSync(join(tmpdir(), "home-"));
    mkdirSync(join(home, ".snpa"));
    symlinkSync(stacks({ mine: MINIMAL, "node-pnpm": MINIMAL }), join(home, ".snpa", "stacks"));
    const r = cliIn(home, "stacks", "list");
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /^mine\tnode:22\t利用者$/m);
    assert.match(r.out, /^node-pnpm\tnode:22\t利用者（同梱を上書き）$/m);
  });

  it("list: 不正な定義も表示する", () => {
    const r = cli("stacks", "list", "--stacks-dir", mixed);
    assert.equal(r.code, 0);
    assert.match(r.out, /^bad\t（不正/m);
    assert.match(r.out, /^good\tnode:22\t利用者$/m);
  });

  it("validate: 1 つでも不正なら 30。名前を指定すればそれだけを見る", () => {
    const all = cli("stacks", "validate", "--stacks-dir", mixed);
    assert.equal(all.code, 30);
    assert.match(all.out, /^OK good\t利用者$/m);
    assert.match(all.out, /^OK node-pnpm\t同梱$/m);
    assert.match(all.err, /NG bad\n利用者 .*\n- test: /);
    assert.equal(cli("stacks", "validate", "good", "--stacks-dir", mixed).code, 0);
    assert.equal(cli("stacks", "validate", "none", "--stacks-dir", mixed).code, 30);
  });

  it("show: 継承後の値を、項目ごとの出所を付けて表示する", () => {
    const dir = stacks({ a: "extends: node-pnpm\ntest: pnpm test:unit\nlint: null\nenv: { MINE: x, NODE_OPTIONS: null }\n", bad: "extends: none\n", good: MINIMAL });
    const r = cli("stacks", "show", "a", "--stacks-dir", dir);
    assert.equal(r.code, 0, r.err);
    for (const line of [`# a: 利用者（node-pnpm を継承） ${join(dir, "a")}`, "test: pnpm test:unit # 利用者", "# lint: 利用者が外した", "allowHosts: # 継承元", '  CI: "true" # 継承元', "  MINE: x # 利用者", "  # NODE_OPTIONS: 利用者が外した", "prompts: {} # 既定値"]) {
      assert.ok(r.out.split("\n").includes(line), `${line}\n---\n${r.out}`);
    }
    assert.match(cli("stacks", "show", "node-pnpm").out, /^test: pnpm test # 同梱$/m);
    assert.match(cli("stacks", "show", "good", "--stacks-dir", dir).out, /^setup: \[\] # 既定値$/m);
    const bad = cli("stacks", "show", "bad", "--stacks-dir", dir);
    assert.deepEqual([bad.code, bad.out], [30, ""]);
    assert.match(bad.err, /NG bad\n利用者 .*\n- extends: 継承元がありません/);
  });

  it("services があっても、validate と show は成功する", () => {
    const dir = stacks({ a: `${MINIMAL}services: { db: { image: x, ready: y } }\n` });
    assert.equal(cli("stacks", "validate", "a", "--stacks-dir", dir).code, 0);
    const r = cli("stacks", "show", "a", "--stacks-dir", dir);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /^services:\n  db: # 利用者\n    image: x$/m);
  });

  it("指定した置き場が無ければ 30", () => {
    for (const c of ["list", "validate"]) {
      const r = cli("stacks", c, "--stacks-dir", join(mixed, "none"));
      assert.equal(r.code, 30);
      assert.match(r.err, /スタック定義の場所を読めません/);
    }
  });

  it("clean は --stacks-dir を受け取って無視する（sandbox.cli に書くと、run と同じく付くため）", () => {
    const r = cli("--stacks-dir", "x", "clean", "--output-dir", join(stacks(), "none"));
    assert.equal(r.code, 30);
    assert.match(r.err, /outputDir がありません/); // 引数の検査は通っている
    assert.doesNotMatch(r.err, /usage:/);
  });

  it("使い方の誤りは usage を表示して 30", () => {
    for (const args of [["stacks"], ["stacks", "list", "x"], ["stacks", "validate", "a", "b"], ["stacks", "show"], ["stacks", "show", "a", "b"], ["run", "--stacks-dir", "x"], ["clean"], ["clean", "x", "--output-dir", "x"], ["stacks", "list", "--output-dir", "x"], ["doctor", "x"], ["stacks", "list", "--stack", "x"]]) {
      const r = cli(...args);
      assert.equal(r.code, 30, args.join(" "));
      assert.match(r.err, /usage:/);
    }
  });
});
