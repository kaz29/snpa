import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";

/* `snpa report` とスキル /improve は消した（issue #249） */

const ROOT = resolve(import.meta.dirname, "../../..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

describe("snpa report と /improve は残っていない", () => {
  it("report の処理と、/improve のスキルが無い", () => {
    for (const path of ["packages/orchestrator/src/report.ts", ".claude/skills/improve"]) {
      assert.ok(!existsSync(join(ROOT, path)), path);
    }
  });

  it("orchestrator は、report を公開しない", () => {
    assert.ok(!("./report" in JSON.parse(read("packages/orchestrator/package.json")).exports));
  });

  it("AGENTS.md と文書は、snpa report と /improve を案内しない", () => {
    // 指示書と決定の記録は、経緯として残るので対象外
    const docs = execFileSync("git", ["ls-files", "*.md", ":!docs/specs", ":!docs/decisions", ":!docs/decisions.md"], { cwd: ROOT, encoding: "utf8" })
      .split("\n")
      .filter((path) => path && existsSync(join(ROOT, path)));
    assert.ok(docs.includes("AGENTS.md"), docs.join());
    const found = docs.flatMap((path) =>
      read(path)
        .split("\n")
        .flatMap((line, i) => (/snpa(\.mjs)? report\b|report\.ts|\/improve\b/.test(line) ? [`${path}:${i + 1}: ${line}`] : [])),
    );
    assert.deepEqual(found, []);
  });
});
