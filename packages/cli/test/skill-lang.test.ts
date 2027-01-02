import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { writeDraft, writeStop } from "@snpa/common";

/* 英語の環境でも、SKILL.md に書いた watch と reply のコマンドの表示は日本語になる（docs/specs/issue-174.md） */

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

/** command を、英語の環境のシェルで動かし、日本語の表示が出るまで確かめる */
async function runJapanese(t: TestContext, command: string, cwd: string, path = process.env.PATH!) {
  const { runs, projects } = records();
  const line = command.replaceAll("<runsRoot>", runs).replaceAll("<dir>", projects);
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: path, LANG: "en_US.UTF-8", SNPA_LANG: "en", NO_COLOR: "1" };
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
  const expected = watching ? /監視開始[\s\S]*停止 001/ : /(resume|abort)\b/.test(line) ? /を書きました/ : /答えるには/;
  for (const limit = Date.now() + 30_000; watching ? !expected.test(out) : code === undefined; await new Promise((r) => setTimeout(r, 40))) {
    assert.ok(Date.now() < limit && code === undefined, `${line}\n${out}`);
  }
  assert.match(out, expected, line);
  kill();
}

const assertCommands = (list: string[], head: string) => {
  assert.ok(list.some((l) => l.includes(" watch ")) && list.some((l) => l.includes(" reply ")), list.join("\n"));
  for (const command of list) assert.ok(command.startsWith(head), command);
};

describe("snpa-watch のスキルのコマンドの言語", () => {
  it("リポジトリの原本のコマンドは、英語の環境でも日本語で表示する", { timeout: 120_000 }, async (t) => {
    const list = commands(readFileSync(join(ROOT, SKILL), "utf8"));
    assertCommands(list, "SNPA_LANG=ja node packages/cli/bin/snpa.mjs ");
    for (const command of list) await runJapanese(t, command, ROOT);
  });

  it("配布物に入る版のコマンドは SNPA_LANG=ja snpa で、英語の環境でも日本語で表示する", { timeout: 180_000 }, async (t) => {
    execFileSync(process.execPath, ["--import", "tsx", "scripts/build.ts"], { cwd: CLI, stdio: "pipe" });
    const dist = join(CLI, "dist/snpa.mjs");
    const cwd = tmp();
    execFileSync(process.execPath, [dist, "skill", "install"], { cwd, stdio: "pipe" });
    const bin = tmp();
    writeFileSync(join(bin, "snpa"), `#!/bin/sh\nexec '${process.execPath}' '${dist}' "$@"\n`, { mode: 0o755 });
    const list = commands(readFileSync(join(cwd, SKILL), "utf8"));
    assertCommands(list, "SNPA_LANG=ja snpa ");
    for (const command of list) await runJapanese(t, command, cwd, `${bin}:${process.env.PATH}`);
  });
});
