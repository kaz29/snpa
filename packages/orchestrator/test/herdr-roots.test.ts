import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { writeClosed, writeStop } from "@snpa/common";
import { reportToHerdr } from "../src/herdr.js";
import { RunStateFile, runDir, saveState } from "../src/orchestrator/state.js";
import { T, sleep } from "./helpers.js";

/* 複数の runsRoot の一部が読めないときに、herdr に伝える状態（docs/specs/issue-206.md） */

/** 状態を調べる間隔（1 秒）より長く待つ。伝え直さないことを確かめるため */
const SETTLE_MS = 2_500;

/** プロジェクト a と b の runsRoot と、呼ばれた内容を記録する偽の herdr */
function start(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "herdr-roots-"));
  const [a, b] = ["a", "b"].map((name) => join(root, name)) as [string, string];
  mkdirSync(a);
  mkdirSync(b);
  const log = join(root, "herdr.jsonl");
  const bin = join(root, "herdr");
  writeFileSync(bin, `#!${process.execPath}\nrequire("node:fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + "\\n");\n`);
  chmodSync(bin, 0o755);
  /** 「状態 メッセージ」 */
  const views = () =>
    (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : []).map((l) => {
      const args = JSON.parse(l) as string[];
      const flag = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
      return args[1] === "release-agent" ? "release" : [flag("--state"), flag("--message")].filter(Boolean).join(" ");
    });
  const report = () => {
    const stop = reportToHerdr(
      { bin, paneId: "w1:p1", env: { PATH: process.env.PATH } },
      () => [{ runsRoot: a, project: "a" }, { runsRoot: b, project: "b" }],
      () => {},
    );
    t.after(stop);
  };
  const until = async (cond: () => boolean, what: string) => {
    const deadline = Date.now() + 15_000;
    while (!cond()) {
      assert.ok(Date.now() < deadline, `${what}にならない。今まで: ${JSON.stringify(views())}`);
      await sleep(50);
    }
  };
  const shows = (expected: string) => until(() => views().at(-1) === expected, `「${expected}」`);
  return { a, b, views, report, until, shows };
}

const wait = (runsRoot: string, n: number) =>
  writeStop(runDir(runsRoot, `issue-${n}`), {
    runId: `issue-${n}`, createdAt: new Date().toISOString(), kind: "needs_human", message: "m", allowedActions: ["abort"],
  });
const run = (runsRoot: string, n: number) =>
  saveState(runsRoot, RunStateFile.parse({ runId: `issue-${n}`, issueId: String(n), issueNumber: n, branch: `ai/issue-${n}`, baseSha: "x", specPath: "x.md", stack: "node", status: "running" }));

/* ディレクトリをファイルに置き換えて、読めなくする（root で動かすと chmod では失敗しない） */
const hide = (runsRoot: string) => {
  renameSync(runsRoot, `${runsRoot}.bak`);
  writeFileSync(runsRoot, "");
};
const restore = (runsRoot: string) => {
  rmSync(runsRoot);
  renameSync(`${runsRoot}.bak`, runsRoot);
};

describe("一部の runsRoot が読めないときの herdr への報告", { concurrency: 4 }, () => {
  it("読めないプロジェクトの回答待ちを、消えたことにしない。読めるプロジェクトの回答待ちは伝える", T, async (t) => {
    const h = start(t);
    const stop = wait(h.a, 1);
    h.report();
    await h.shows("blocked 回答待ち 1 件: a/issue-1");

    hide(h.a);
    await sleep(SETTLE_MS);
    assert.equal(h.views().at(-1), "blocked 回答待ち 1 件: a/issue-1", JSON.stringify(h.views()));
    run(h.b, 2);
    await sleep(SETTLE_MS);
    assert.equal(h.views().at(-1), "blocked 回答待ち 1 件: a/issue-1", JSON.stringify(h.views()));

    wait(h.b, 3);
    await h.until(() => /^blocked .*b\/issue-3/.test(h.views().at(-1) ?? ""), "b/issue-3 の回答待ち");

    // 読めるようになれば、また全体の状態を伝える
    restore(h.a);
    writeClosed(runDir(h.a, "issue-1"), { stopId: stop.stopId, closedAt: new Date().toISOString(), reason: "superseded" });
    await h.shows("blocked 回答待ち 1 件: b/issue-3");
  });

  it("読めないプロジェクトで実行中だったものを、idle にしない", T, async (t) => {
    const h = start(t);
    run(h.a, 1);
    h.report();
    await h.shows("working 実行中 1 件: a/issue-1");
    hide(h.a);
    await sleep(SETTLE_MS);
    assert.equal(h.views().at(-1), "working 実行中 1 件: a/issue-1", JSON.stringify(h.views()));
    restore(h.a);
    rmSync(runDir(h.a, "issue-1"), { recursive: true });
    await h.shows("idle");
  });
});
