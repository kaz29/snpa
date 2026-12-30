import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, it } from "node:test";
import { killAll, noPty, sleep, start } from "../../sandbox/test/follow-display.js";
import { close, ended, linesOf, prOf, putStatus, putStop, screen, snapshot, tmp, write } from "../../sandbox/test/list-helpers.js";

const BIN = resolve(import.meta.dirname, "../bin/snpa.mjs");

/** GITHUB_TOKEN は要らないので、渡さない */
function environment(over: Record<string, string> = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env, ...over };
  delete env.GITHUB_TOKEN;
  return env;
}
const snpa = (args: string[], env: Record<string, string> = {}) =>
  spawnSync(process.execPath, [BIN, ...args], { cwd: tmp(), encoding: "utf8", env: environment(env), timeout: 20_000 });

/** プロジェクトの置き場に <name>/config.yaml を作る。runsRoot の指定が無ければ、行を書かない */
function project(projects: string, name: string, { runsRoot, apiBase, repo = name }: { runsRoot?: string; apiBase?: string; repo?: string } = {}) {
  const dir = join(projects, name);
  const config = {
    repo: { owner: "your-org", name: repo, cloneUrl: `https://github.com/your-org/${repo}.git`, ...(apiBase ? { apiBase } : {}) },
    ...(runsRoot === undefined ? {} : { runsRoot }),
    sandbox: { cli: ["snpa"] },
  };
  write(join(dir, "config.yaml"), JSON.stringify(config)); // JSON は YAML としても読める
  return { dir, runs: runsRoot ?? join(dir, "runs") };
}

const all = (projects: string, ...more: string[]) => ["status", "--all", "--projects-dir", projects, ...more];

function list(projects: string): string {
  const r = snpa(all(projects));
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

function refused(args: string[], env: Record<string, string> = {}): string {
  const r = snpa(args, env);
  assert.equal(r.status, 30, `${args.join(" ")}\n${r.stdout}${r.stderr}`);
  assert.equal(r.stdout, "", args.join(" "));
  assert.notEqual(r.stderr.trim(), "");
  return r.stderr;
}

function row(out: string, name: string): string {
  const lines = linesOf(out, name);
  assert.equal(lines.length, 1, `${name} の行は 1 行:\n${out}`);
  return lines[0]!;
}

afterEach(killAll);

describe("status --all", () => {
  it("runsRoot を省略したプロジェクトと、別の場所にしたプロジェクトの run を、<プロジェクト>/<run> の名前でまとめて表示する", () => {
    const projects = tmp();
    const api = project(projects, "order-api");
    const web = project(projects, "order-web", { runsRoot: join(tmp(), "elsewhere") });
    putStatus(join(api.runs, "issue-12"), ended("blocked"));
    putStop(join(api.runs, "issue-12"));
    putStatus(join(web.runs, "issue-12"));
    putStatus(join(web.runs, "your-org", "order-web", "issue-3"), { ...ended("succeeded"), pr: prOf(41) });
    const before = snapshot(projects);
    const out = list(projects);
    assert.match(row(out, "order-api/issue-12"), /質問 2 件/);
    assert.match(row(out, "order-web/issue-12"), /実装/);
    assert.match(row(out, "order-web/your-org/order-web/issue-3"), /pull\/41/);
    assert.match(out, /回答待ち 1/);
    assert.match(out, /実行中 1/);
    assert.match(out, /完了 1/);
    assert.ok(out.indexOf("order-api/issue-12") < out.indexOf("order-web/issue-12"));
    assert.deepEqual(snapshot(projects), before, "何も書かない");
  });

  it("auth に書いた環境変数が無くても表示する", () => {
    const projects = tmp();
    const api = project(projects, "order-api");
    write(
      join(api.dir, "config.yaml"),
      JSON.stringify({
        repo: { owner: "your-org", name: "order-api", cloneUrl: "https://github.com/your-org/order-api.git" },
        sandbox: { cli: ["snpa"] },
        auth: { githubTokenEnv: "GITHUB_TOKEN_NOT_SET", anthropicApiKeyEnv: "ANTHROPIC_API_KEY_NOT_SET" },
      }),
    );
    putStatus(join(api.runs, "issue-1"));
    row(list(projects), "order-api/issue-1");
  });

  it("--projects-dir が無ければ、~/.snpa/projects を使う", () => {
    const home = tmp();
    const api = project(join(home, ".snpa", "projects"), "order-api");
    putStatus(join(api.runs, "issue-1"));
    const r = snpa(["status", "--all"], { HOME: home });
    assert.equal(r.status, 0, r.stderr);
    row(r.stdout, "order-api/issue-1");
  });

  for (const [name, config] of [
    ["YAML として読めない", "repo: ["],
    ["項目が足りない", "repo: {}\n"],
    ["runsRoot が相対パス", JSON.stringify({ repo: { owner: "o", name: "r", cloneUrl: "x" }, runsRoot: "./runs", sandbox: { cli: ["snpa"] } })],
    ["config.yaml が無い", undefined],
  ] as const) {
    it(`設定が壊れた（${name}）プロジェクトは「設定を読めません」と出し、ほかは表示する`, () => {
      const projects = tmp();
      mkdirSync(join(projects, "broken-one"));
      if (config !== undefined) write(join(projects, "broken-one", "config.yaml"), config);
      putStatus(join(project(projects, "order-api").runs, "issue-1"));
      const out = list(projects);
      assert.match(out, /broken-one[^\n]*設定を読めません|設定を読めません[^\n]*broken-one/);
      row(out, "order-api/issue-1");
    });
  }

  it("start が止める、同じリポジトリや違う apiBase の組み合わせでも、表示する", () => {
    const projects = tmp();
    const a = project(projects, "a-one", { repo: "same" });
    const b = project(projects, "b-two", { repo: "same" });
    const c = project(projects, "c-ghes", { apiBase: "https://ghes.example.com/api/v3" });
    for (const p of [a, b, c]) putStatus(join(p.runs, "issue-1"));
    const out = list(projects);
    for (const name of ["a-one", "b-two", "c-ghes"]) row(out, `${name}/issue-1`);
  });

  it("runsRoot がまだ無い、run が 0 件のプロジェクトは誤りにせず、全体で 0 件ならその旨を出して 0", () => {
    const projects = tmp();
    project(projects, "no-runs-yet");
    mkdirSync(project(projects, "empty").runs);
    assert.match(list(projects), /run が(ありません|まだありません)|run は(ありません|まだありません)|run[^\n]*0 件/);
    putStatus(join(project(projects, "busy").runs, "issue-1"));
    row(list(projects), "busy/issue-1");
  });

  it("どのプロジェクトも設定を読めなくても、それを出して 0", () => {
    const projects = tmp();
    write(join(projects, "broken-one", "config.yaml"), "repo: [");
    const out = list(projects);
    assert.match(out, /broken-one/);
    assert.match(out, /設定を読めません/);
  });

  it("壊れた記録があっても、ほかの run を表示する。終わった run は、全プロジェクトを合わせて新しい 5 件", () => {
    const projects = tmp();
    const a = project(projects, "a");
    const b = project(projects, "b");
    for (let i = 1; i <= 4; i++) {
      putStatus(join(a.runs, `done-${i}`), ended("succeeded", i * 60_000));
      putStatus(join(b.runs, `done-${i}`), ended("succeeded", (i + 10) * 60_000));
    }
    write(join(a.runs, "bad", "out", "status.json"), "{");
    close(join(b.runs, "resume"), putStop(join(b.runs, "resume")), "resumed");
    const out = list(projects);
    assert.match(row(out, "a/bad"), /記録を読めません/);
    row(out, "b/resume");
    assert.match(out, /完了 8/);
    assert.equal(out.match(/\/done-\d/g)?.length, 5, out);
    assert.equal(linesOf(out, "b/done-2").length, 0, out);
  });

  it("プロジェクトが 1 つも無いか、置き場が無ければ、理由を示して 30", () => {
    const empty = tmp();
    assert.match(refused(all(empty)), /プロジェクトがありません/);
    const none = join(empty, "no-such-dir");
    assert.ok(refused(all(none)).includes(none));
    assert.match(refused(["status", "--all"], { HOME: tmp() }), /プロジェクト/);
  });

  it("<dir> との併用や、--all の無い --projects-dir は、使い方の誤りで 30", () => {
    const projects = tmp();
    const api = project(projects, "order-api");
    putStatus(join(api.runs, "issue-1"));
    for (const args of [
      all(projects, api.runs),
      ["status", api.runs, "--all"],
      ["status", "--follow", "--all", "--projects-dir", projects, api.runs],
      ["status", "--projects-dir", projects],
      ["status", "--projects-dir", projects, api.runs],
      ["status", "--all", "--projects-dir", projects, "--stack", "x"],
    ]) {
      const reason = refused(args);
      assert.match(reason, /usage|--all/, args.join(" "));
      assert.doesNotMatch(reason, /Unknown option/, args.join(" "));
    }
  });
});

describe("status --all: 回答案の状況", () => {
  it("未解決の blocked に、回答案の状況を添える", () => {
    const projects = tmp();
    const api = project(projects, "order-api");
    const dir = join(api.runs, "issue-12");
    putStop(dir);
    const event = { schemaVersion: 1, runId: "issue-12", seq: 0, ts: new Date().toISOString(), type: "draft_failed", stopId: "001", message: "失敗の理由の本文" };
    write(join(dir, "orchestrator-events.jsonl"), `${JSON.stringify(event)}\n`);
    const out = list(projects);
    assert.match(row(out, "order-api/issue-12"), /前に停止、回答案は作れませんでした$/);
    assert.ok(!out.includes("失敗の理由の本文"), out);
  });
});

describe("status --all: runsRoot の重なり", () => {
  const cases: [string, (base: string) => [string, string]][] = [
    ["同じ場所", (base) => [join(base, "shared"), join(base, "shared")]],
    ["入れ子", (base) => [join(base, "shared"), join(base, "shared", "inner")]],
    ["リンクの先が同じ", (base) => {
      mkdirSync(join(base, "shared"));
      symlinkSync(join(base, "shared"), join(base, "link"));
      return [join(base, "shared"), join(base, "link")];
    }],
    ["リンクを解決すると入れ子", (base) => {
      mkdirSync(join(base, "shared", "inner"), { recursive: true });
      symlinkSync(join(base, "shared", "inner"), join(base, "link"));
      return [join(base, "link"), join(base, "shared")];
    }],
  ];
  for (const [name, make] of cases) {
    it(`${name}なら、一覧を出さず、重なったプロジェクトと理由を示して 30`, async () => {
      const projects = tmp();
      const [one, two] = make(tmp());
      project(projects, "first-one", { runsRoot: one });
      project(projects, "second-one", { runsRoot: two });
      putStatus(join(project(projects, "other").runs, "issue-1"));
      const reason = refused(all(projects));
      assert.match(reason, /first-one/);
      assert.match(reason, /second-one/);
      assert.match(reason, /重な/);
      if (noPty) return;
      const f = start([BIN, ...all(projects, "--follow")], { tty: true });
      const { code } = await f.exited;
      assert.equal(code, 30, f.out());
      assert.match(f.out(), /重な/);
    });
  }
});

describe("status --all --follow", () => {
  it("端末でなければ、snpa watch を案内して 30", () => {
    const projects = tmp();
    putStatus(join(project(projects, "order-api").runs, "issue-1"));
    assert.match(refused(all(projects, "--follow")), /端末[^]*snpa watch/);
  });

  it("run が 0 件でも待ち、2 つのプロジェクトの変化と新しい run を反映する。後から足したプロジェクトは反映しない", { skip: noPty }, async () => {
    const projects = tmp();
    const api = project(projects, "order-api");
    const web = project(projects, "order-web", { runsRoot: join(tmp(), "not-yet", "runs") });
    const f = start([BIN, ...all(projects, "--follow")], { tty: true, env: { GITHUB_TOKEN: "" } });
    const shows = (done: (t: string) => boolean, what: string) => f.waitFor((o) => done(screen(o, 160, 50).text), what);
    await sleep(2_000);
    assert.ok(f.alive(), f.out());

    putStatus(join(api.runs, "issue-1"));
    putStatus(join(web.runs, "issue-2"));
    await shows((t) => t.includes("order-api/issue-1") && t.includes("order-web/issue-2") && /実行中 2/.test(t), "2 つの run");

    const late = project(projects, "late-one");
    putStatus(join(late.runs, "issue-9"));
    putStatus(join(api.runs, "issue-1"), { ...ended("succeeded"), pr: prOf(41) });
    putStop(join(web.runs, "issue-2"));
    await shows((t) => /回答待ち 1/.test(t) && /完了 1/.test(t) && t.includes("pull/41") && t.includes("質問 2 件"), "2 つの変化");
    await sleep(1_500);
    assert.ok(!screen(f.out(), 160, 50).text.includes("late-one"), f.out());

    const { code } = await f.interrupt();
    assert.equal(code, 0, f.out());
  });
});
