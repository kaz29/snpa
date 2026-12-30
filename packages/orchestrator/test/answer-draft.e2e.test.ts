import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createLogView } from "../src/log-view.js";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import { T, body, dirOf, eventsOf, reply, settle, setup, type Setup } from "./helpers.js";
import { fakeGitHub, project, projectsRoot, snpaStart, writeConfig } from "./projects-helpers.js";

/* 回答案を作成中か、作成済みか、作れなかったかを伝える（docs/specs/issue-227.md） */

const TIMEOUT_MS = 1_234_000;
const NOW = new Date("2026-12-30T05:11:47.000Z");
const PROPOSER = { proposer: { command: ["true"], timeoutMs: TIMEOUT_MS } };

interface Log {
  level: "debug" | "info" | "warn" | "error";
  message: string;
  meta?: Record<string, unknown>;
}

const add = (s: Setup, n: number) => s.tracker.add({ number: n, title: "[blocked]", body, labels: ["ai:ready"] });
/** draft_started を足す前でも型が通るように、緩い型で読む */
const events = (s: Setup, n: number) => eventsOf(s, n) as unknown as Record<string, unknown>[];
const draftEvents = (s: Setup, n: number) => events(s, n).filter((e) => String(e.type).startsWith("draft_"));
const started = (stopId: string, round: number) => ({ type: "draft_started", stopId, round, expiresAt: new Date(NOW.getTime() + TIMEOUT_MS).toISOString() });
const pick = (e: Record<string, unknown>) => {
  const { schemaVersion: _, runId: __, seq: ___, ts: ____, ...rest } = e;
  return rest;
};

/** ログを取れる Orchestrator */
function logged(s: Setup) {
  const logs: Log[] = [];
  const orch = new Orchestrator({
    config: s.config, tracker: s.tracker, proposer: s.proposer, git: s.git, runner: s.runner, now: () => NOW,
    log: (level, message, meta) => logs.push({ level, message, meta }),
  });
  /** 停止のログより後の info（回答案のログ） */
  const afterStop = () => {
    const at = logs.findIndex((l) => l.message === "stopped; waiting for human");
    assert.ok(at >= 0, "停止のログがありません");
    return logs.slice(at + 1).filter((l) => l.level === "info");
  };
  return { orch, logs, afterStop };
}
const make = (over: Record<string, unknown> = {}) => setup({ ...PROPOSER, ...over }, { now: () => NOW });
const shown = (l: Log) => createLogView({ color: false })({ ...l, runsRoot: "/path/to/runs", readyLabel: "ai:ready" }, NOW)!;

describe("回答案の作成の記録とログ", { concurrency: 4 }, () => {
  it("成功: 作り始める前に draft_started を残し、開始と成功を info のログに出す。端末の表示は指示書の例のとおり", T, async () => {
    const s = make();
    add(s, 1);
    const { orch, logs, afterStop } = logged(s);
    const propose = s.proposer.propose.bind(s.proposer);
    let during: unknown[] = [];
    let logsDuring = 0;
    s.proposer.propose = async (input) => {
      during = draftEvents(s, 1).map(pick);
      logsDuring = afterStop().length;
      return propose(input);
    };
    await settle(orch);

    assert.deepEqual(during, [started("001", 1)], "作成中の記録");
    assert.equal(logsDuring, 1, "作成中に、開始のログが出ている");
    assert.deepEqual(draftEvents(s, 1).map(pick), [started("001", 1), { type: "draft_written", stopId: "001", round: 1 }]);

    const lines = afterStop();
    assert.equal(lines.length, 2, JSON.stringify(logs));
    assert.deepEqual(lines.map((l) => l.meta?.runId), ["issue-1", "issue-1"]);
    assert.match(shown(lines[0]!), /^12\/30 \d\d:\d\d:\d\d 💭 issue-1  回答案を作成しています$/);
    assert.match(shown(lines[1]!), /^12\/30 \d\d:\d\d:\d\d 💡 issue-1  回答案を作成しました\n {18}回答する: snpa reply \/path\/to\/runs$/);
    for (const text of [JSON.stringify(logs), ...lines.map(shown)]) assert.doesNotMatch(text, /AI案|揃えるのが自然/);
  });

  it("失敗: draft_started の後に draft_failed を残し、成功のログは出さない。失敗の表示は今のまま", T, async () => {
    const s = make();
    s.proposer.propose = async () => {
      throw new Error("proposer down");
    };
    add(s, 2);
    const { orch, logs, afterStop } = logged(s);
    await settle(orch);

    assert.deepEqual(draftEvents(s, 2).map(pick), [started("001", 1), { type: "draft_failed", stopId: "001", message: "proposer down" }]);
    assert.equal(afterStop().length, 1, JSON.stringify(logs));
    assert.match(shown(afterStop()[0]!), /💭 issue-2  回答案を作成しています$/);
    const failed = logs.filter((l) => l.message === "failed to draft answers");
    assert.equal(failed.length, 1);
    assert.equal(failed[0]!.level, "error");
    assert.match(shown(failed[0]!), /❌ issue-2  回答案を作れませんでした: proposer down$/);
  });

  it("再起動後の作り直しでも、draft_started を残し、開始と成功のログを出す", T, async () => {
    const s = make();
    add(s, 3);
    await settle(logged(s).orch);
    rmSync(join(dirOf(s, 3), "stops", "001.draft.json"));
    const before = draftEvents(s, 3).length;

    const { orch, logs } = logged(s);
    orch.recover();
    await settle(orch);

    assert.deepEqual(draftEvents(s, 3).slice(before).map(pick), [started("001", 1), { type: "draft_written", stopId: "001", round: 1 }]);
    const lines = logs.filter((l) => l.level === "info" && l.meta?.runId === "issue-3").map(shown);
    assert.equal(lines.filter((l) => l.includes("💭 issue-3  回答案を作成しています")).length, 1, lines.join("\n"));
    assert.equal(lines.filter((l) => l.includes("💡 issue-3  回答案を作成しました")).length, 1, lines.join("\n"));
  });

  it("往復の上限では draft_started を残さず、回答案のログも出さない。再起動しても同じ", T, async () => {
    const s = make({ maxProposalRounds: 1 });
    add(s, 4);
    const first = logged(s);
    await settle(first.orch);
    // 回答後にもう一度 blocked になった状態を作る（偽 sandbox は resolutions があると止まらない）
    reply(s, 4);
    const start = s.runner.start.bind(s.runner);
    s.runner.start = (req) => start({ ...req, resolutions: [] });
    const { orch, logs } = logged(s);
    await settle(orch);
    s.runner.start = start;
    const again = logged(s);
    again.orch.recover();
    await settle(again.orch);

    assert.ok(events(s, 4).some((e) => e.type === "proposal_round_limit"));
    assert.deepEqual(draftEvents(s, 4).filter((e) => e.stopId === "002"), []);
    for (const l of [...logs, ...again.logs]) assert.doesNotMatch(l.level === "info" ? shown(l) : "", /回答案/);
  });
});

describe("snpa start の回答案のログ", { concurrency: 2 }, () => {
  /** stdin の質問に、回答案を返すコマンド */
  const PROPOSE = `let t="";process.stdin.on("data",(d)=>(t+=d)).on("end",()=>console.log(JSON.stringify(JSON.parse(t).blockers.map((b)=>({blockerId:b.id,answer:"秘密の回答案",rationale:"理由"})))))`;
  async function one() {
    const gh = await fakeGitHub();
    const dir = projectsRoot();
    const { s, yaml } = project(dir, gh, "order-api", { file: { proposer: { command: [process.execPath, "-e", PROPOSE] } } });
    const other = projectsRoot();
    writeConfig(other, "single", { ...yaml, runsRoot: s.config.runsRoot });
    add(s, 1);
    return { s, single: join(other, "single", "config.yaml") };
  }

  it("端末には、停止の後に、作成の開始と成功を出す", T, async () => {
    const { s, single } = await one();
    const p = snpaStart(["-f", single], { env: { NODE_OPTIONS: "--import=data:text/javascript,process.stdout.isTTY=true", NO_COLOR: "1" } });
    await p.wait(() => /回答案を作成しました\n.*回答する:.*\n/.test(p.output()), "作成の成功の表示");
    await p.stop();
    const time = String.raw`\d{1,2}/\d{1,2} \d\d:\d\d:\d\d`;
    const out = p.output();
    const stoppedAt = out.indexOf("🙋 issue-1");
    const creating = out.search(new RegExp(`^${time} 💭 issue-1  回答案を作成しています$`, "m"));
    const created = out.search(new RegExp(`^${time} 💡 issue-1  回答案を作成しました$`, "m"));
    assert.ok(stoppedAt >= 0 && stoppedAt < creating && creating < created, out);
    const next = out.slice(created).split("\n")[1]!;
    assert.match(next, /^ +回答する: snpa reply /, out);
    assert.ok(next.endsWith(`回答する: snpa reply ${s.config.runsRoot}`), out);
    assert.ok(!out.includes("秘密の回答案"), out);
  });

  it("端末でなければ、同じ 2 つを info の JSON で出す", T, async () => {
    const { single } = await one();
    const p = snpaStart(["-f", single]);
    const after = () => {
      const logs = p.logs();
      // JSON では、停止のログの message は停止の理由になる
      const at = logs.findIndex((l) => l.level === "warn" && l.kind === "blocked");
      return at < 0 ? [] : logs.slice(at + 1).filter((l) => l.level === "info" && l.runId === "issue-1");
    };
    await p.wait(() => after().length >= 2, "回答案の 2 つのログ");
    await p.stop();
    assert.equal(after().length, 2, p.output());
    assert.notEqual(after()[0]!.message, after()[1]!.message);
    assert.ok(!p.output().includes("秘密の回答案"), p.output());
  });
});
