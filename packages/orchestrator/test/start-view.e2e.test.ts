import assert from "node:assert/strict";
import { realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import { T, body, settle, setup, type Setup } from "./helpers.js";
import { fakeGitHub, project, projectsRoot, snpaStart, writeConfig, type RunOptions } from "./projects-helpers.js";

/* `snpa start` の出力の形と、run の完了のログ（docs/specs/issue-211.md） */

// 日本語の表示を確かめるので、SNPA_LANG を付けずに流しても日本語にする
process.env.SNPA_LANG = "ja";

/** 子プロセスの標準出力を、端末とみなさせる */
const TTY = "--import=data:text/javascript,process.stdout.isTTY=true";
const tty = (env: Record<string, string | undefined> = {}): RunOptions => ({ env: { NODE_OPTIONS: TTY, NO_COLOR: undefined, ...env } });
const piped: RunOptions = { env: { NO_COLOR: undefined } };

const TIME = String.raw`\d{1,2}/\d{1,2} \d\d:\d\d:\d\d`;
const WAITING = "issue を待っています: o/order-api（ラベル ai:ready）";
const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

async function one(config: Record<string, unknown> = {}) {
  const gh = await fakeGitHub();
  const dir = projectsRoot();
  const { s, yaml } = project(dir, gh, "order-api", { config });
  // -f で 1 件だけを動かすための設定。runsRoot を書く
  // --all の置き場の中に置くと、同じリポジトリのプロジェクトが 2 つになるので、別の場所にする
  const other = projectsRoot();
  writeConfig(other, "single", { ...yaml, runsRoot: s.config.runsRoot });
  return { gh, dir, s, single: join(other, "single", "config.yaml") };
}
const add = (s: Setup, n: number, title: string) => s.tracker.add({ number: n, title, body, labels: ["ai:ready"] });

describe("snpa start の出力の形", { concurrency: 4 }, () => {
  const waiting = async (args: string[], opts: RunOptions) => {
    const p = snpaStart(args, opts);
    await p.wait(() => p.output().includes("待っています") || p.output().includes("waiting for issues"), "待ち始めたログ");
    await p.stop();
    return p;
  };
  const assertJson = (p: Awaited<ReturnType<typeof waiting>>) => {
    assert.ok(!p.output().includes("\x1b"), p.output());
    assert.equal(p.started().length, 1, p.output());
    assert.ok(!p.output().includes("待っています"), p.output());
  };

  it("端末では、色の付いた見やすい表示にする", T, async () => {
    const { single } = await one();
    const p = await waiting(["-f", single], tty());
    const first = p.output().split("\n")[0]!;
    assert.match(first, new RegExp(`^\\x1b\\[34m${TIME} 👂 `), p.output());
    assert.ok(first.endsWith(`${WAITING}\x1b[39m`), p.output());
    assert.deepEqual(p.logs(), [], "JSON は出さない");
    assert.ok(!p.output().includes("waiting for issues"), p.output());
    assert.ok(plain(p.output()).includes("SIGTERM"), "終了の合図のログも出す");
    assert.ok(!p.output().includes("stopping children"), p.output());
  });

  it("端末でも、NO_COLOR があれば色を付けない", T, async () => {
    const { single } = await one();
    const p = await waiting(["-f", single], tty({ NO_COLOR: "1" }));
    assert.ok(!p.output().includes("\x1b"), p.output());
    assert.match(p.output(), new RegExp(`^${TIME} 👂 issue を待っています`), p.output());
  });

  it("端末でなければ、今の JSON のままにする", T, async () => {
    const { single } = await one();
    assertJson(await waiting(["-f", single], piped));
  });

  it("--json を付ければ、端末でも JSON にする", T, async () => {
    const { single } = await one();
    assertJson(await waiting(["--json", "-f", single], tty()));
  });

  it("--all でも、端末なら見やすい表示、--json なら JSON にする", T, async () => {
    const { dir } = await one();
    const p = await waiting(["--all", "--projects-dir", dir], tty({ NO_COLOR: "1" }));
    assert.ok(p.output().includes("👂"), p.output());
    assert.deepEqual(p.logs(), []);
    const json = await waiting(["--all", "--json", "--projects-dir", dir], tty());
    assert.ok(json.logs().some((l) => l.project === "order-api" && l.message === "started; waiting for issues"), json.output());
  });

  for (const args of [["--json", "--check"], ["--check", "--json", "--all"]]) {
    it(`${args.join(" ")} は、使い方の誤り（2）`, T, async () => {
      const { dir, single } = await one();
      const p = snpaStart([...args, ...(args.includes("--all") ? ["--projects-dir", dir] : ["-f", single])]);
      assert.equal(await p.exitCode(), 2, p.output());
      // --json を知らないための失敗ではなく、併用できないことを伝える
      assert.ok(!p.output().includes("Unknown option"), p.output());
      assert.match(p.output(), /(--json.*--check|--check.*--json).*(使えません|指定できません)/, p.output());
      assert.match(p.output(), /usage: snpa start .*\[--json\]/, p.output());
    });
  }

  it("端末には、開始と完了（PR の URL）を出す", T, async () => {
    const { s, single } = await one();
    add(s, 1, "[ok]");
    const p = snpaStart(["-f", single], tty({ NO_COLOR: "1" }));
    await p.wait(() => p.output().includes("完了しました"), "完了の表示");
    await p.stop();
    assert.match(p.output(), new RegExp(`^${TIME} 🔨 issue-1  開始しました$`, "m"));
    assert.match(p.output(), new RegExp(`^${TIME} 🍺 issue-1  完了しました: https://example\\.test/pull/1$`, "m"));
  });

  it("端末の停止には、設定の runsRoot を使った回答のコマンドを出す。--all では名前にプロジェクト名を付ける", T, async () => {
    const { s, dir } = await one();
    add(s, 1, "[blocked]");
    const p = snpaStart(["--all", "--projects-dir", dir], tty({ NO_COLOR: "1" }));
    await p.wait(() => p.output().includes("回答する:"), "停止の表示");
    await p.stop();
    assert.match(p.output(), new RegExp(`^${TIME} 🙋 order-api/issue-1  質問`, "m"));
    assert.ok(p.output().includes(`回答する: snpa reply ${realpathSync(s.config.runsRoot)}\n`), p.output());
  });

  it("JSON には、完了のログが project と PR の URL を付けて 1 回だけ出る", T, async () => {
    const { s, dir } = await one();
    add(s, 1, "[ok]");
    const p = snpaStart(["--all", "--projects-dir", dir], piped);
    const succeeded = () => p.logs().filter((l) => l.message === "run succeeded");
    await p.wait(() => succeeded().length > 0, "完了のログ");
    await p.stop();
    assert.equal(succeeded().length, 1, p.output());
    const { ts: _, ...line } = succeeded()[0]!;
    assert.deepEqual(line, { level: "info", message: "run succeeded", project: "order-api", runId: "issue-1", pr: "https://example.test/pull/1" });
  });
});

describe("run の完了のログ", () => {
  const logged = (s: Setup) => {
    const logs: { level: string; message: string; meta?: Record<string, unknown> }[] = [];
    const orch = new Orchestrator({
      config: s.config, tracker: s.tracker, proposer: s.proposer, git: s.git, runner: s.runner,
      log: (level, message, meta) => logs.push({ level, message, meta }),
    });
    return { orch, succeeded: () => logs.filter((l) => l.message === "run succeeded"), logs };
  };

  it("PR の URL を付けて、1 回だけ出る", T, async () => {
    const s = setup();
    add(s, 1, "[ok]");
    const { orch, succeeded } = logged(s);
    await settle(orch);
    await orch.tick();
    assert.deepEqual(succeeded(), [{ level: "info", message: "run succeeded", meta: { runId: "issue-1", pr: "https://example.test/pull/1" } }]);
  });

  it("PR の URL を取得できなければ、pr は null", T, async () => {
    const s = setup();
    add(s, 2, "[no_pr]");
    const { orch, succeeded } = logged(s);
    await settle(orch);
    assert.deepEqual(succeeded().map((l) => l.meta), [{ runId: "issue-2", pr: null }]);
  });

  it("ラベルの更新に失敗してやり直しても、増えない", T, async () => {
    const s = setup();
    add(s, 3, "[gate]");
    const { orch, succeeded, logs } = logged(s);
    await orch.tick();
    s.tracker.failNext("setLabels", 2);
    writeFileSync(join(s.config.runsRoot, "issue-3", "out", "release"), "");
    await settle(orch);
    await orch.tick();
    await orch.tick();
    assert.ok(logs.some((l) => l.message.startsWith("failed to update labels")), "失敗している");
    assert.equal(succeeded().length, 1);
  });

  it("停止した run では出ない", T, async () => {
    const s = setup();
    add(s, 4, "[blocked]");
    add(s, 5, "[fatal]");
    const { orch, succeeded } = logged(s);
    await settle(orch);
    assert.deepEqual(succeeded(), []);
  });
});
