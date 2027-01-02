import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import type { LogLevel } from "../src/orchestrator/ports.js";
import { body, sleep, type Setup } from "./helpers.js";

/* 完了の hook（docs/specs/issue-193.md）のテストの共通処理。偽のコマンドは、stdin と環境変数を記録する */

/** 偽のコマンドが出す文。snpa のログに載ってはいけない */
export const HOOK_OUTPUT = "hook-output-must-not-be-logged";

/**
 * mode: ok は 0 で終わる。fail は 3 で終わる。hang は子プロセス（SIGTERM を無視する）を起動して終わらない。
 * gate は、release(deliveryId, 終了コード) を呼ぶまで待つ
 */
export type HookMode = "ok" | "fail" | "hang" | "gate";

export interface HookCall {
  input: any;
  env: Record<string, string>;
  argv: string[];
  cwd: string;
  pid: number;
  childPid?: number;
}

export function fakeHook() {
  const dir = mkdtempSync(join(tmpdir(), "hook-"));
  const path = join(dir, "hook");
  writeFileSync(
    path,
    `#!${process.execPath}
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const dir = ${JSON.stringify(dir)};
let text = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => (text += c));
process.stdin.on("end", () => {
  const mode = fs.readFileSync(dir + "/mode", "utf8");
  const input = JSON.parse(text);
  const record = { input, env: process.env, argv: process.argv.slice(2), cwd: process.cwd(), pid: process.pid };
  if (mode === "hang") {
    const child = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{});require('fs').writeFileSync(process.argv[1],'');setTimeout(()=>{},60000)", dir + "/ready-" + process.pid], { stdio: "ignore" });
    record.childPid = child.pid;
  }
  const name = dir + "/call-" + String(process.hrtime.bigint()).padStart(24, "0") + "-" + process.pid;
  const publish = () => {
    fs.writeFileSync(name + ".tmp", JSON.stringify(record));
    fs.renameSync(name + ".tmp", name + ".json");
  };
  process.stdout.write(${JSON.stringify(HOOK_OUTPUT)} + "\\n");
  process.stderr.write(${JSON.stringify(HOOK_OUTPUT)} + "\\n");
  if (mode === "hang") {
    // 子プロセスが SIGTERM を無視する準備を終えてから、記録を見せる
    const wait = setInterval(() => {
      if (!fs.existsSync(dir + "/ready-" + process.pid)) return;
      clearInterval(wait);
      publish();
    }, 10);
    setTimeout(() => process.exit(1), 60000);
    return;
  }
  publish();
  if (mode === "ok") process.exitCode = 0;
  if (mode === "fail") process.exitCode = 3;
  if (mode === "gate") {
    const release = dir + "/release-" + input.deliveryId;
    const wait = setInterval(() => {
      if (!fs.existsSync(release)) return;
      const code = fs.readFileSync(release, "utf8");
      if (code === "") return;
      fs.rmSync(release);
      clearInterval(wait);
      process.exit(Number(code));
    }, 20);
    setTimeout(() => process.exit(1), 60000);
  }
});
`,
    { mode: 0o755 },
  );
  const mode = (m: HookMode) => writeFileSync(join(dir, "mode"), m);
  mode("ok");
  const calls = (): HookCall[] =>
    readdirSync(dir)
      .filter((f) => f.startsWith("call-") && f.endsWith(".json"))
      .sort()
      .map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")));
  return {
    dir,
    path,
    mode,
    calls,
    ids: () => calls().map((c) => c.input.deliveryId as string),
    release: (deliveryId: string, code: number) => writeFileSync(join(dir, `release-${deliveryId}`), String(code)),
    /** 設定の hooks */
    hooks: (over: Record<string, unknown> = {}) => ({ review: { command: [path], ...over } }),
    /** 残ったプロセスを止める */
    cleanup: () => {
      for (const c of calls()) {
        for (const pid of [c.pid, c.childPid]) {
          if (pid !== undefined && alive(pid)) process.kill(pid, "SIGKILL");
        }
      }
    },
  };
}
export type FakeHook = ReturnType<typeof fakeHook>;

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    return !/^\d+ \(.*\) Z/s.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return !existsSync("/proc/self/stat");
  }
}

export async function waitFor(cond: () => boolean, what: string, ms = 20_000) {
  const deadline = Date.now() + ms;
  while (!cond()) {
    assert.ok(Date.now() < deadline, `timeout: ${what}`);
    await sleep(30);
  }
}

/** 条件が満たされるまで tick を回す */
export async function until(orch: Orchestrator, cond: () => boolean, what: string, ms = 30_000) {
  const deadline = Date.now() + ms;
  while (!cond()) {
    assert.ok(Date.now() < deadline, `timeout: ${what}`);
    await orch.tick();
    await sleep(30);
  }
}

/** しばらく tick を回す。呼ばれないことを確かめるときに使う */
export async function idle(orch: Orchestrator, times = 25) {
  for (let i = 0; i < times; i++) {
    await orch.tick();
    await sleep(40);
  }
}

/** 起動した偽のコマンドがすべて終わり、その結果が扱われるまで回す */
export async function processed(orch: Orchestrator, hook: FakeHook) {
  await waitFor(() => hook.calls().every((c) => !alive(c.pid)), "hook の終了");
  await idle(orch, 12);
}

export const completed = (s: Setup, n: number) => s.tracker.labelsOf(String(n)).includes("ai:review");

export function addIssue(s: Setup, n: number, title = "[ok]") {
  s.tracker.add({ number: n, title, body, labels: ["ai:ready"] });
}

export interface LogEntry {
  level: LogLevel;
  message: string;
  meta?: Record<string, unknown>;
}

/** ログを集めるオーケストレーターを作る */
export function logged(s: Setup) {
  const logs: LogEntry[] = [];
  const make = (config = s.config) =>
    new Orchestrator({
      config,
      tracker: s.tracker,
      proposer: s.proposer,
      git: s.git,
      runner: s.runner,
      now: (s as Setup & { now?: () => Date }).now,
      log: (level, message, meta) => logs.push({ level, message, meta }),
    });
  const text = () => logs.map((l) => JSON.stringify(l)).join("\n");
  /** deliveryId を含むログ */
  const about = (deliveryId: string) => logs.filter((l) => JSON.stringify(l).includes(deliveryId));
  return { logs, make, text, about };
}
