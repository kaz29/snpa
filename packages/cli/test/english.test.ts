import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { assertEnglish, expectEnglish, node } from "../../common/test/english-check.js";
import { putStatus, putStop, tmp, write } from "../../sandbox/test/list-helpers.js";

/* SNPA_LANG=en の別プロセスで、snpa コマンドを動かす。オーケストレーターの文は対象外（#174） */
const BIN = resolve(import.meta.dirname, "../bin/snpa.mjs");
const snpa = (args: string[], env: Record<string, string> = {}, cwd?: string) => node([BIN, ...args], { env, cwd });

function project(projects: string, name: string, runsRoot?: string) {
  const dir = join(projects, name);
  write(join(dir, "config.yaml"), JSON.stringify({
    repo: { owner: "o", name, cloneUrl: `https://github.com/o/${name}.git` },
    ...(runsRoot ? { runsRoot } : {}),
    sandbox: { cli: ["snpa"] },
  }));
  return join(dir, "runs");
}

describe("英語の表示: snpa", () => {
  it("--help は、sandbox とオーケストレーターの使い方を英語で出す", async () => {
    expectEnglish(await snpa(["--help"]), 0, "snpa run --spec", "snpa start", "snpa reply", "snpa completion");
    expectEnglish(await snpa([]), 30, "snpa start");
    expectEnglish(await snpa(["nope"]), 30, "snpa start");
  });

  it("status --all: 一覧と注意書き", async () => {
    const projects = tmp();
    const runs = project(projects, "api");
    putStatus(join(runs, "issue-1"));
    putStop(join(runs, "issue-2"), { message: "stopped", blockers: [{ id: "q1", kind: "other", question: "limit?", evidence: "", impact: "", options: [] }] });
    write(join(projects, "broken", "config.yaml"), "{}");
    expectEnglish(await snpa(["status", "--all", "--projects-dir", projects]), 0, "api/issue-1", "broken", "snpa start --all --check");
  });

  it("status --all: 引数の誤りと、runsRoot の重なり", async () => {
    const projects = tmp();
    const shared = tmp();
    project(projects, "a", shared);
    project(projects, "b", shared);
    expectEnglish(await snpa(["status", "--all", "--projects-dir", projects]), 30, "runsRoot", shared);
    expectEnglish(await snpa(["status", "--all", "dir"]), 30, "--all", "usage:");
    expectEnglish(await snpa(["status", "--projects-dir", projects]), 30, "--projects-dir", "usage:");
    expectEnglish(await snpa(["status", "--all", "--help"]), 0, "usage:");
  });

  it("skill install: 書き出し、同じ内容、違う内容、失敗。SKILL.md の中身は変えない", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "snpa-en-skill-"));
    const skill = join(cwd, ".claude/skills/snpa-watch/SKILL.md");
    const install = (...args: string[]) => snpa(["skill", "install", ...args], {}, cwd);
    expectEnglish(await install(), 0, "SKILL.md");
    assert.equal(readFileSync(skill, "utf8"), readFileSync(resolve(import.meta.dirname, "../../../.claude/skills/snpa-watch/SKILL.md"), "utf8"));
    expectEnglish(await install(), 0, "SKILL.md");
    writeFileSync(skill, "mine");
    expectEnglish(await install(), 1, "--force");
    expectEnglish(await install("--help"), 0, "usage:");
    expectEnglish(await install("--bogus"), 1, "usage:");
    expectEnglish(await snpa(["skill"], {}, cwd), 1, "usage:");
    const blocked = mkdtempSync(join(tmpdir(), "snpa-en-skill-"));
    writeFileSync(join(blocked, ".claude"), "");
    expectEnglish(await snpa(["skill", "install"], {}, blocked), 1, "SKILL.md");
  });

  it("completion: 使い方と、候補の説明", async () => {
    expectEnglish(await snpa(["completion"]), 1, "usage:");
    for (const shell of ["zsh", "bash"]) expectEnglish(await snpa(["completion", shell]), 0, "snpa __complete");

    const root = tmp();
    mkdirSync(join(root, "issue-1", "stops"), { recursive: true });
    writeFileSync(join(root, "issue-1", "stops", "001.json"), "{}");
    const top = await snpa(["__complete", ""]);
    const commands = top.out.split("\n").filter(Boolean).map((l) => l.split("\t")[0]!);
    assert.ok(commands.includes("run") && commands.includes("doctor"), top.out);
    const words = [
      [""], ["-"], ["stacks", ""], ["stacks", "show", ""], ["reply", root, ""], ["reply", root, "issue-1", ""], ["skill", ""], ["propose", ""], ["completion", ""], ["doctor", "--stack", ""],
      ...commands.map((c) => [c, "-"]),
    ];
    for (const args of words) {
      const r = await snpa(["__complete", ...args]);
      assert.equal(r.code, 0, r.err);
      if (args[0] !== "completion" || args[1] !== "-") assert.ok(r.out.trim(), args.join(" ")); // completion にはオプションが無い
      assertEnglish(r.out + r.err, args.join(" "));
    }
  });
});
