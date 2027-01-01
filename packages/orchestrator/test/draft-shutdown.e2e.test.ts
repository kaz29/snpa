import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { readStops } from "@snpa/common";
import { T, body, dirOf, sleep } from "./helpers.js";
import { fakeGitHub, project, projectsRoot, snpaStart, writeConfig } from "./projects-helpers.js";

/* snpa start を終了すると、proposer を子プロセスごと止める（docs/specs/issue-242.md） */

const leftovers: number[] = [];
after(() => {
  for (const pid of leftovers) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // 終了している
    }
  }
});

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  // 親を失って終了したプロセスは、片付けられるまでゾンビとして残ることがある
  try {
    return !/^\d+ \(.*\) Z/s.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return !existsSync("/proc/self/stat");
  }
};

/**
 * answer があれば、すぐに回答案を返す。無ければ、SIGTERM を無視する子プロセスを起動して、終わらない。
 * 自分と子の PID を pids に書く
 */
const PROPOSER = `
const { appendFileSync, existsSync } = require("node:fs");
const { spawn } = require("node:child_process");
const [, , pids, answer] = process.argv;
let input = "";
process.stdin.on("data", (d) => (input += d)).on("end", () => {
  if (existsSync(answer)) return console.log(JSON.stringify(JSON.parse(input).blockers.map((b) => ({ blockerId: b.id, answer: "作り直した案", rationale: "理由" }))));
  const code = 'process.on("SIGTERM", () => {}); require("node:fs").appendFileSync(process.argv[1], process.pid + "\\\\n"); setInterval(() => {}, 1000)';
  spawn(process.execPath, ["-e", code, pids], { stdio: "ignore" });
  appendFileSync(pids, process.pid + "\\n");
  setInterval(() => {}, 1000);
});
`;

describe("snpa start の終了と proposer", { concurrency: 2 }, () => {
  // SIGHUP は、端末を閉じたときに届く。後始末をせずに、そのシグナルで終わる
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
    it(`${signal} で終了すると、proposer の子プロセスが残らず、次の起動で回答案を作り直す`, T, async () => {
      const gh = await fakeGitHub();
      const work = mkdtempSync(join(tmpdir(), "proposer-"));
      const script = join(work, "proposer.cjs");
      const pidFile = join(work, "pids");
      const answer = join(work, "answer");
      writeFileSync(script, PROPOSER);
      const dir = projectsRoot();
      const { s, yaml } = project(dir, gh, "order-api", { file: { proposer: { command: [process.execPath, script, pidFile, answer] } } });
      const single = projectsRoot();
      writeConfig(single, "single", { ...yaml, runsRoot: s.config.runsRoot });
      const config = join(single, "single", "config.yaml");
      s.tracker.add({ number: 1, title: "[blocked]", body, labels: ["ai:ready"] });

      const pids = () => (existsSync(pidFile) ? readFileSync(pidFile, "utf8").split("\n").filter(Boolean).map(Number) : []);
      const first = snpaStart(["-f", config]);
      await first.wait(() => pids().length === 2, "proposer と、その子の起動");
      leftovers.push(...pids());
      assert.ok(pids().every(alive));
      if (signal === "SIGHUP") {
        first.child.kill(signal);
        await first.exitCode();
        assert.equal(first.child.signalCode, signal);
      } else {
        await first.stop(signal);
      }

      const deadline = Date.now() + 5_000;
      while (pids().some(alive) && Date.now() < deadline) await sleep(30);
      assert.deepEqual(pids().filter(alive), [], "proposer の子プロセスが残っている");

      writeFileSync(answer, "");
      const second = snpaStart(["-f", config]);
      const draft = () => {
        const d = readStops(dirOf(s, 1))[0]!.draft;
        return d?.ok ? d.value.proposals[0]!.answer : null;
      };
      await second.wait(() => draft() !== null, "回答案の作り直し");
      assert.equal(draft(), "作り直した案");
      await second.stop();
    });
  }
});
