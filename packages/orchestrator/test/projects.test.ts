import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { describe, it } from "node:test";
import { T } from "./helpers.js";
import { fakeGitHub, project, projectsRoot, snpaStart, writeConfig, type GitHub, type RunOptions } from "./projects-helpers.js";

/* `snpa start --all` の一覧、読み込み、検証（docs/specs/issue-206.md） */

const all = (dir: string, ...more: string[]) => ["--all", "--projects-dir", dir, ...more];
const locks = (runs: string) => (existsSync(runs) ? readdirSync(runs).filter((n) => n.startsWith(".snpa-start-")) : []);
/** 待ち始めたログの、project と repo */
const startedOf = (p: ReturnType<typeof snpaStart>) => p.started().map((l) => `${l.project} ${l.repo}`).sort();

/** 起動せずに終わり、GitHub を 1 回も呼ばないことを確かめる */
async function refused(gh: GitHub, args: string[], code: number, opts: RunOptions = {}) {
  const p = snpaStart(args, opts);
  assert.equal(await p.exitCode(), code, p.output());
  assert.equal(p.started().length, 0, p.output());
  assert.equal(gh.requests.length, 0, `GitHub を呼ばない:\n${p.output()}`);
  return p.output();
}

describe("プロジェクトの一覧", { concurrency: 4 }, () => {
  it("projects の直下の config.yaml をすべて動かす。. で始まる名前は無視し、runsRoot は省略すると <プロジェクト>/runs になる", T, async () => {
    const gh = await fakeGitHub();
    const dir = projectsRoot();
    project(dir, gh, "order-api");
    project(dir, gh, "user-api");
    writeConfig(dir, ".draft", { broken: true });
    mkdirSync(join(dir, ".empty"));
    const p = snpaStart(all(dir));
    await p.wait(() => p.started().length >= 2 && gh.count("order-api") > 0 && gh.count("user-api") > 0);
    assert.deepEqual(startedOf(p), ["order-api o/order-api", "user-api o/user-api"]);
    for (const line of p.started()) {
      assert.equal(line.runsRoot, join(realpathSync(dir), line.project as string, "runs"));
      assert.ok(existsSync(line.runsRoot as string));
    }
    assert.ok(!p.output().includes("draft"), p.output());
    await p.stop();
    assert.deepEqual([...locks(join(dir, "order-api", "runs")), ...locks(join(dir, "user-api", "runs"))], [], "占有を手放す");
  });

  it("--projects-dir を省くと ~/.snpa/projects を読む", T, async () => {
    const gh = await fakeGitHub();
    const home = realpathSync(mkdtempSync(join(tmpdir(), "home-")));
    const dir = join(home, ".snpa", "projects");
    project(dir, gh, "order-api");
    const p = snpaStart(["--all"], { env: { HOME: home } });
    await p.wait(() => p.started().length >= 1);
    assert.deepEqual(startedOf(p), ["order-api o/order-api"]);
    assert.equal(p.started()[0]!.runsRoot, join(dir, "order-api", "runs"));
    await p.stop();
  });

  it("--projects-dir が相対パスでも、runsRoot は絶対パスになる", T, async () => {
    const gh = await fakeGitHub();
    const dir = projectsRoot();
    project(dir, gh, "order-api");
    const p = snpaStart(all("projects"), { cwd: dirname(dir) });
    await p.wait(() => p.started().length >= 1);
    assert.equal(p.started()[0]!.runsRoot, join(realpathSync(dir), "order-api", "runs"));
    await p.stop();
  });

  it("絶対パスの runsRoot は、そのまま使う", T, async () => {
    const gh = await fakeGitHub();
    const dir = projectsRoot();
    const runs = join(realpathSync(mkdtempSync(join(tmpdir(), "runs-"))), "elsewhere");
    project(dir, gh, "order-api", { file: { runsRoot: runs } });
    const p = snpaStart(all(dir));
    await p.wait(() => p.started().length >= 1);
    assert.equal(p.started()[0]!.runsRoot, runs);
    await p.stop();
  });

  it("apiBase の末尾の / と大文字小文字だけの違いは、同じ接続先として動かす", T, async () => {
    const gh = await fakeGitHub();
    const dir = projectsRoot();
    project(dir, gh, "one");
    project(dir, gh, "two", { repo: { apiBase: `${gh.apiBase.replace("http:", "HTTP:")}/` } });
    const p = snpaStart(all(dir));
    await p.wait(() => p.started().length >= 2 && gh.count("one") > 0 && gh.count("two") > 0);
    await p.stop();
  });

  for (const [name, make] of [
    ["置き場が無い", () => projectsRoot()],
    ["プロジェクトが 1 つも無い", () => {
      const dir = projectsRoot();
      mkdirSync(join(dir, ".hidden"), { recursive: true });
      return dir;
    }],
  ] as const) {
    it(`${name}ときは、場所を示して 2 で終わる`, T, async () => {
      const gh = await fakeGitHub();
      const dir = make();
      const output = await refused(gh, all(dir), 2);
      assert.ok(output.includes(dir), output);
    });
  }
});

describe("起動時の誤り", { concurrency: 4 }, () => {
  it("全プロジェクトの誤りをまとめて示し、正しいプロジェクトも起動しない", T, async () => {
    const gh = await fakeGitHub();
    const dir = projectsRoot();
    project(dir, gh, "good");
    project(dir, gh, "bad-value", { file: { concurrency: 0 } });
    project(dir, gh, "relative-runs", { file: { runsRoot: "./runs" } });
    project(dir, gh, "no-proposer", { file: { proposer: undefined } });
    mkdirSync(join(dir, "no-config"));
    mkdirSync(join(dir, "broken-yaml"));
    writeFileSync(join(dir, "broken-yaml", "config.yaml"), "repo: [unclosed\n");
    const outside = projectsRoot();
    project(outside, gh, "target");
    symlinkSync(join(outside, "target"), join(dir, "linked"));

    const output = await refused(gh, all(dir), 2);
    for (const name of ["bad-value", "relative-runs", "no-proposer", "no-config", "broken-yaml", "linked"]) assert.ok(output.includes(name), `${name}:\n${output}`);
    assert.match(output, /concurrency/);
    assert.match(output, /runsRoot/);
    assert.match(output, /proposer/);
    assert.match(output, /シンボリックリンク/);
    assert.ok(!existsSync(join(dir, "good", "runs")), "正しいプロジェクトの runs も作らない");
  });

  const single: [string, (dir: string, gh: GitHub) => void, RegExp][] = [
    ["config.yaml が無い", (dir) => mkdirSync(join(dir, "x-project")), /config\.yaml/],
    ["プロジェクトがシンボリックリンク", (dir, gh) => {
      const outside = projectsRoot();
      project(outside, gh, "x-project");
      symlinkSync(join(outside, "x-project"), join(dir, "x-project"));
    }, /シンボリックリンク/],
    ["runsRoot が相対パス", (dir, gh) => void project(dir, gh, "x-project", { file: { runsRoot: "runs" } }), /runsRoot/],
  ];
  for (const [name, make, message] of single) {
    it(`${name}と、起動せずに 2 で終わる`, T, async () => {
      const gh = await fakeGitHub();
      const dir = projectsRoot();
      project(dir, gh, "good");
      make(dir, gh);
      const output = await refused(gh, all(dir), 2);
      assert.match(output, message);
      assert.ok(output.includes("x-project"), output);
    });
  }

  it("同じリポジトリのプロジェクトがあれば、両方の名前を示して起動しない（大文字と小文字、apiBase の末尾の / は区別しない）", T, async () => {
    const gh = await fakeGitHub();
    const dir = projectsRoot();
    project(dir, gh, "first-one", { repo: { name: "Api" } });
    project(dir, gh, "second-one", { repo: { name: "api", apiBase: `${gh.apiBase}/` } });
    const output = await refused(gh, all(dir), 2);
    assert.ok(output.includes("first-one") && output.includes("second-one"), output);
  });

  for (const [name, args, file] of [
    ["常駐", [], {}],
    ["--check", ["--check"], {}],
    ["ほかの誤りと、URL に認証情報がある", [], { proposer: undefined }],
  ] as const) {
    it(`apiBase が違うプロジェクトがあれば、名前と接続先を示して起動せず、どこにもトークンを送らない（${name}）`, T, async () => {
      const gh = await fakeGitHub();
      const other = await fakeGitHub();
      const dir = projectsRoot();
      const host = (g: GitHub) => new URL(g.apiBase).host;
      project(dir, gh, "first-one");
      project(dir, gh, "second-one");
      const others = "proposer" in file;
      project(dir, other, "ghes-one", { repo: others ? { apiBase: `http://user:dummy-secret@${host(other)}/api/v3` } : {}, file });
      const output = await refused(gh, all(dir, ...args), 2);
      assert.equal(other.requests.length, 0, output);
      assert.ok(output.includes(`${host(gh)}: first-one、second-one`), output);
      assert.ok(output.includes(`${host(other)}${others ? "/api/v3" : ""}: ghes-one`), output);
      assert.match(output, /--projects-dir/, "直し方を示す");
      assert.ok(!output.includes("dummy-secret"), "URL の認証情報は出さない");
      if (others) assert.match(output, /proposer が未設定/);
    });
  }

  for (const name of ["同じパスを指定", "片方が、もう片方の省略時の場所を指定"]) {
    it(`runsRoot が重なれば、両方の名前を示して起動しない（${name}）`, T, async () => {
      const gh = await fakeGitHub();
      const dir = projectsRoot();
      const shared = name === "同じパスを指定" ? join(dirname(dir), "shared") : join(dir, "first-one", "runs");
      project(dir, gh, "first-one", name === "同じパスを指定" ? { file: { runsRoot: shared } } : {});
      project(dir, gh, "second-one", { file: { runsRoot: `${shared}/` } });
      const output = await refused(gh, all(dir), 2);
      assert.ok(output.includes("first-one") && output.includes("second-one"), output);
      assert.match(output, /runsRoot/);
    });
  }

  const withOtherError: [string, Record<string, unknown>][] = [
    ["runsRoot が相対パス", { runsRoot: "runs" }],
    ["proposer が無い", { proposer: undefined }],
  ];
  for (const [name, file] of withOtherError) {
    it(`ほかの誤り（${name}）があるプロジェクトも、リポジトリの重複をまとめて示す`, T, async () => {
      const gh = await fakeGitHub();
      const dir = projectsRoot();
      project(dir, gh, "first-one", { repo: { name: "api" } });
      project(dir, gh, "second-one", { repo: { name: "api" }, file });
      const output = await refused(gh, all(dir), 2);
      // 誤りの無い first-one の名前は、重複の表示にしか出ない
      assert.match(output, /first-one、second-one: 同じリポジトリ/);
      assert.match(output, new RegExp(Object.keys(file)[0]!), "ほかの誤りも示す");
    });
  }

  it("ほかの誤り（proposer が無い）があるプロジェクトも、runsRoot の重複をまとめて示す", T, async () => {
    const gh = await fakeGitHub();
    const dir = projectsRoot();
    const shared = join(dirname(dir), "shared");
    project(dir, gh, "first-one", { file: { runsRoot: shared } });
    project(dir, gh, "second-one", { file: { runsRoot: shared, proposer: undefined } });
    const output = await refused(gh, all(dir), 2);
    assert.match(output, /first-one、second-one: runsRoot が重なっています/);
    assert.match(output, /proposer/);
  });

  it("相対パスの runsRoot どうしは、重複として扱わない（書いた場所が決まらない）", T, async () => {
    const gh = await fakeGitHub();
    const dir = projectsRoot();
    project(dir, gh, "first-one", { file: { runsRoot: "runs" } });
    project(dir, gh, "second-one", { file: { runsRoot: "runs" } });
    const output = await refused(gh, all(dir), 2);
    assert.match(output, /runsRoot が相対パス/);
    assert.doesNotMatch(output, /重なって/);
  });

  it("GITHUB_TOKEN が無ければ 2 で終わる", T, async () => {
    const gh = await fakeGitHub();
    const dir = projectsRoot();
    project(dir, gh, "order-api");
    const output = await refused(gh, all(dir), 2, { env: { GITHUB_TOKEN: undefined } });
    assert.match(output, /GITHUB_TOKEN/);
  });

  it("1 つでも runsRoot の持ち主が違えば、取得済みの占有を手放して 1 で終わる", T, async () => {
    const gh = await fakeGitHub();
    const dir = projectsRoot();
    project(dir, gh, "a-first");
    project(dir, gh, "b-second");
    project(dir, gh, "c-third");
    mkdirSync(join(dir, "b-second", "runs"), { recursive: true });
    writeFileSync(join(dir, "b-second", "runs", "snpa-owner.json"), JSON.stringify({ apiBase: gh.apiBase, owner: "o", name: "another" }));
    const output = await refused(gh, all(dir), 1);
    assert.match(output, /別のリポジトリ/);
    for (const name of ["a-first", "b-second", "c-third"]) assert.deepEqual(locks(join(dir, name, "runs")), [], name);
  });

  it("別の snpa start が使っている runsRoot があれば、1 で終わり、ほかの占有を残さない", T, async () => {
    const gh = await fakeGitHub();
    const dir = projectsRoot();
    project(dir, gh, "a-first");
    const running = snpaStart(all(dir));
    await running.wait(() => running.started().length >= 1);
    const other = projectsRoot();
    project(other, gh, "b-free");
    project(other, gh, "c-taken", { file: { runsRoot: join(dir, "a-first", "runs") } });
    const p = snpaStart(all(other));
    assert.equal(await p.exitCode(), 1, p.output());
    assert.equal(p.started().length, 0, p.output());
    assert.deepEqual(locks(join(other, "b-free", "runs")), []);
    assert.equal(locks(join(dir, "a-first", "runs")).length, 1, "動いているほうの占有は残る");
    await running.stop();
  });

  it("以前の版の run が残るプロジェクトがあれば、どれも起動せずに 1 で終わる", T, async () => {
    const gh = await fakeGitHub();
    const dir = projectsRoot();
    project(dir, gh, "a-good");
    project(dir, gh, "b-legacy");
    const run = join(dir, "b-legacy", "runs", "issue-9");
    mkdirSync(run, { recursive: true });
    writeFileSync(join(run, "state.json"), JSON.stringify({ status: "awaiting_approval" }));
    const output = await refused(gh, all(dir), 1);
    assert.ok(output.includes("b-legacy"), output);
    for (const name of ["a-good", "b-legacy"]) assert.deepEqual(locks(join(dir, name, "runs")), [], name);
  });
});

describe("引数の誤り", { concurrency: 4 }, () => {
  const cases: [string, (dir: string, config: string) => string[]][] = [
    ["--all と -f", (dir, config) => ["--all", "--projects-dir", dir, "-f", config]],
    ["--all と --file", (dir, config) => ["--all", "--projects-dir", dir, "--file", config]],
    ["--all と設定の位置引数", (dir, config) => ["--all", "--projects-dir", dir, config]],
    ...["0", "-1", "1.5", "abc", ""].map((v): [string, (dir: string) => string[]] => [`--max-runs が "${v}"`, (dir) => ["--all", "--projects-dir", dir, `--max-runs=${v}`]]),
  ];
  for (const [name, args] of cases) {
    it(`${name}は、使い方を示して 2 で終わる`, T, async () => {
      const gh = await fakeGitHub();
      const dir = projectsRoot();
      project(dir, gh, "order-api");
      const output = await refused(gh, args(dir, join(dir, "order-api", "config.yaml")), 2);
      assert.match(output, /usage: snpa start/);
      // 使い方に --all が載っている。「知らないオプション」で終わっていない
      assert.match(output, /--all/);
      assert.doesNotMatch(output, /Unknown option/);
    });
  }
});

describe("--all --check", { concurrency: 2 }, () => {
  it("プロジェクトごとに見出しを付けて順に表示し、NG が 1 件でもあれば 1。何も起動しない", T, async () => {
    const gh = await fakeGitHub();
    const dir = projectsRoot();
    project(dir, gh, "user-api", { file: { defaultStack: "node" } });
    project(dir, gh, "order-api", { repo: { cloneUrl: join(dirname(dir), "no-such.git") } });
    const p = snpaStart(all(dir, "--check"));
    assert.equal(await p.exitCode(), 1, p.output());
    const out = p.output();
    assert.equal(p.started().length, 0, out);
    // それぞれの見出しの後に、そのプロジェクトの点検が続く
    const order = out.indexOf("order-api");
    const user = out.indexOf("user-api", order + 1);
    assert.ok(order >= 0 && user > order, out);
    assert.match(out.slice(order, user), /^NG {3}cloneUrl/m);
    assert.match(out.slice(user), /^(OK {3}|注意 )cloneUrl/m);
    assert.match(out.slice(user), /sandbox\.cli/);
    for (const name of ["order-api", "user-api"]) assert.deepEqual(locks(join(dir, name, "runs")), []);
  });

  it("設定の誤りは、--check でもまとめて示して 2", T, async () => {
    const gh = await fakeGitHub();
    const dir = projectsRoot();
    project(dir, gh, "a-bad", { file: { concurrency: 0 } });
    project(dir, gh, "b-bad", { file: { runsRoot: "runs" } });
    const output = await refused(gh, all(dir, "--check"), 2);
    assert.ok(output.includes("a-bad") && output.includes("b-bad"), output);
  });
});

it("README と設計書に、--all の説明と決定がある", () => {
  const root = join(import.meta.dirname, "../../..");
  for (const doc of ["packages/cli/README.md", "docs/orchestrator.md", "docs/architecture.md", "docs/cloud.md"]) {
    assert.match(readFileSync(join(root, doc), "utf8"), /--all/, relative(root, join(root, doc)));
  }
  assert.ok(readdirSync(join(root, "docs/decisions")).some((f) => /^D206-.+\.md$/.test(f)), "docs/decisions/D206-*.md");
});
