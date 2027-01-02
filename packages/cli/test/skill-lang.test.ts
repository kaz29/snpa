import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { SCHEMA_VERSION, writeClosed, writeDraft, writeReceipt, writeReply, writeStatusAtomic, writeStop } from "@snpa/common";
import { assertEnglish } from "../../common/test/english-check.js";

/* 日本語の環境でも、SKILL.md に書いた watch と reply のコマンドの表示は英語になる（docs/specs/issue-284.md） */

const CLI = resolve(import.meta.dirname, "..");
const ROOT = resolve(CLI, "../..");
const SKILL = ".claude/skills/snpa-watch/SKILL.md";
const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), "snpa-skill-lang-")));

/** bash のコードブロックに書いた、watch と reply のコマンド */
const commands = (skill: string) =>
  [...skill.matchAll(/^```bash\n([\s\S]*?)^```/gm)].flatMap((m) => m[1]!.split("\n")).filter((l) => /\b(watch|reply)\b/.test(l));

/** runsRoot と、それを指すプロジェクトの置き場。issue-12 に、回答案のある停止を 1 件持つ */
function records() {
  const root = tmp();
  const runs = join(root, "runs");
  const projects = join(root, "projects");
  const dir = join(runs, "issue-12");
  const now = new Date().toISOString();
  writeStop(dir, { runId: "issue-12", createdAt: now, kind: "blocked", message: "m", allowedActions: ["resume", "abort"], blockers: [{ id: "b1", kind: "other", question: "q" }] });
  writeDraft(dir, { stopId: "001", createdAt: now, proposals: [{ blockerId: "b1", answer: "50", rationale: "r" }] });
  mkdirSync(join(projects, "a"), { recursive: true });
  writeFileSync(join(projects, "a", "config.yaml"), JSON.stringify({ repo: { owner: "o", name: "r", cloneUrl: "x" }, runsRoot: runs }));
  return { runs, projects };
}

/** command を、日本語の環境のシェルで動かし、英語の表示が出るまで確かめる */
async function runEnglish(t: TestContext, command: string, cwd: string, path = process.env.PATH!) {
  const { runs, projects } = records();
  const line = command.replaceAll("<runsRoot>", runs).replaceAll("<dir>", projects);
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: path, LANG: "ja_JP.UTF-8", LC_ALL: "ja_JP.UTF-8", SNPA_LANG: "ja", NO_COLOR: "1" };
  const child = spawn("/bin/sh", ["-c", line], { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  const kill = () => {
    try {
      process.kill(-child.pid!, "SIGKILL");
    } catch {
      // すでに終わっている
    }
  };
  t.after(kill);
  let out = "";
  for (const s of [child.stdout!, child.stderr!]) s.setEncoding("utf8").on("data", (d: string) => (out += d));
  let code: number | null | undefined;
  child.on("close", (c) => (code = c));
  const watching = / watch /.test(line);
  const expected = watching ? /Started watching[\s\S]*stop 001/ : /(resume|abort)\b/.test(line) ? /Wrote / : /To reply/;
  for (const limit = Date.now() + 30_000; watching ? !expected.test(out) : code === undefined; await new Promise((r) => setTimeout(r, 40))) {
    assert.ok(Date.now() < limit && code === undefined, `${line}\n${out}`);
  }
  assert.match(out, expected, line);
  assertEnglish(out, line);
  kill();
}

const assertCommands = (list: string[], head: string) => {
  assert.ok(list.some((l) => l.includes(" watch ")) && list.some((l) => l.includes(" reply ")), list.join("\n"));
  for (const command of list) assert.ok(command.startsWith(head), command);
};

describe("snpa-watch のスキルのコマンドの言語", () => {
  it("リポジトリの原本のコマンドは、日本語の環境でも英語で表示する", { timeout: 120_000 }, async (t) => {
    const list = commands(readFileSync(join(ROOT, SKILL), "utf8"));
    assertCommands(list, "SNPA_LANG=en node packages/cli/bin/snpa.mjs ");
    for (const command of list) await runEnglish(t, command, ROOT);
  });

  it("配布物に入る版のコマンドは SNPA_LANG=en snpa で、日本語の環境でも英語で表示する", { timeout: 180_000 }, async (t) => {
    execFileSync(process.execPath, ["--import", "tsx", "scripts/build.ts"], { cwd: CLI, stdio: "pipe" });
    const dist = join(CLI, "dist/snpa.mjs");
    const cwd = tmp();
    execFileSync(process.execPath, [dist, "skill", "install"], { cwd, stdio: "pipe" });
    const bin = tmp();
    writeFileSync(join(bin, "snpa"), `#!/bin/sh\nexec '${process.execPath}' '${dist}' "$@"\n`, { mode: 0o755 });
    const text = readFileSync(join(cwd, SKILL), "utf8");
    assertEnglish(text, "配布物に入る SKILL.md");
    const list = commands(text);
    assertCommands(list, "SNPA_LANG=en snpa ");
    for (const command of list) await runEnglish(t, command, cwd, `${bin}:${process.env.PATH}`);
  });
});

/** スキルが出来事の表や手順で引用する、表示の言葉 */
const PHRASES = [
  "Started watching",
  "no draft answer yet",
  "could not create draft answers",
  "no draft answer",
  "draft answers",
  "completed",
  "applied",
  "rejected",
  "resolved",
  "restarted",
  "no response",
  "not been processed",
  "cannot read",
  "runsRoot is gone",
  "cannot read runsRoot",
  "resumed watching runsRoot",
  "Cannot read the config",
];

describe("snpa-watch のスキルと、表示の言葉", () => {
  it("watch が出す言葉と、SKILL.md が引用する言葉が一致する", { timeout: 60_000 }, async (t) => {
    const root = tmp();
    const projects = join(root, "projects");
    const runs = join(root, "a");
    const other = join(root, "b");
    mkdirSync(other, { recursive: true });
    for (const [name, runsRoot] of [["a", runs], ["b", other]] as const) {
      mkdirSync(join(projects, name), { recursive: true });
      writeFileSync(join(projects, name, "config.yaml"), JSON.stringify({ repo: { owner: "o", name, cloneUrl: "x" }, runsRoot }));
    }
    mkdirSync(join(projects, "c"), { recursive: true });
    writeFileSync(join(projects, "c", "config.yaml"), "repo: [");

    const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    const dir = (n: number) => join(runs, `issue-${n}`);
    const stop = (n: number) =>
      writeStop(dir(n), { runId: `issue-${n}`, createdAt: ago(0), kind: "blocked", message: "m", allowedActions: ["resume", "abort"], blockers: [{ id: "b1", kind: "other", question: "q" }] });
    const record = (n: number, event: object) => {
      mkdirSync(dir(n), { recursive: true });
      appendFileSync(join(dir(n), "orchestrator-events.jsonl"), `${JSON.stringify({ schemaVersion: SCHEMA_VERSION, runId: `issue-${n}`, seq: 1, ts: ago(0), ...event })}\n`);
    };
    const reply = (n: number, createdAt: string) =>
      writeReply(dir(n), { runId: `issue-${n}`, createdAt, stopId: "001", action: "resume", answers: [{ blockerId: "b1", answer: "50" }], repliedBy: "kaz" });
    const status = (n: number, state: "running" | "succeeded", at: string) => {
      const done = state === "succeeded";
      writeStatusAtomic(join(dir(n), "out"), {
        schemaVersion: SCHEMA_VERSION, runId: `issue-${n}`, state, phase: "finalize", loop: { current: 1, max: 5 }, branch: `ai/issue-${n}`, headSha: null, pushedSha: null,
        pr: done ? { url: "https://github.com/o/a/pull/1", number: 1 } : null,
        lastReview: null, startedAt: at, updatedAt: at, finishedAt: done ? at : null, heartbeatAt: at, exitCode: done ? 0 : null, error: null, artifacts: {},
      });
    };

    stop(1);
    record(2, { type: "draft_failed", stopId: "001", message: "x" });
    stop(2);
    record(3, { type: "proposal_round_limit", round: 4 });
    stop(3);
    stop(4);
    writeClosed(dir(4), { stopId: "001", closedAt: ago(0), reason: "restarted" });
    for (const [n, result] of [[5, "accepted"], [6, "rejected"]] as const) {
      stop(n);
      reply(n, ago(0));
      writeReceipt(dir(n), result === "accepted" ? { replyId: "001", processedAt: ago(0), stopId: "001", result } : { replyId: "001", processedAt: ago(0), stopId: "001", result, reason: "x" });
    }
    status(7, "succeeded", ago(0));
    status(8, "running", ago(10));
    stop(9);
    reply(9, ago(10));

    const child = spawn(process.execPath, [join(CLI, "bin/snpa.mjs"), "watch", "--all", "--projects-dir", projects, "--since", ago(30)], {
      env: { ...process.env, SNPA_LANG: "en" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    t.after(() => child.kill("SIGKILL"));
    let out = "";
    for (const s of [child.stdout, child.stderr]) s.setEncoding("utf8").on("data", (d: string) => (out += d));
    const until = async (text: string) => {
      for (const limit = Date.now() + 20_000; !out.includes(text); await new Promise((r) => setTimeout(r, 50))) {
        assert.ok(Date.now() < limit && child.exitCode === null, `${text} が出ない:\n${out}`);
      }
    };
    await until("issue-9: reply 001 has not been processed");
    writeDraft(dir(1), { stopId: "001", createdAt: ago(0), proposals: [] });
    await until("are ready");
    renameSync(other, `${other}-moved`);
    await until("b: runsRoot is gone");
    writeFileSync(other, "not a directory");
    await until("b: cannot read runsRoot");
    rmSync(other);
    mkdirSync(other);
    await until("b: resumed watching runsRoot");

    const skill = readFileSync(join(ROOT, SKILL), "utf8").toLowerCase();
    for (const phrase of PHRASES) {
      assert.ok(out.toLowerCase().includes(phrase.toLowerCase()), `表示に ${phrase} がありません:\n${out}`);
      assert.ok(skill.includes(phrase.toLowerCase()), `SKILL.md に ${phrase} がありません`);
    }
  });
});
