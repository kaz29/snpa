import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { snpa } from "./i18n-helpers.js";

/* 英語で記録した停止を、日本語の環境で表示し、回答して再開できる（docs/specs/issue-174.md） */

// 言語は読み込みの時点で決まるので、設定してから読み込む
process.env.SNPA_LANG = "ja";
const { T, body, dirOf, lastStop, settle, setup, stateOf } = await import("./helpers.js");

describe("英語で記録した停止", () => {
  it("そのまま表示し、回答して再開できる", T, async () => {
    const s = setup();
    s.tracker.add({ number: 1, title: "[blocked]", body, labels: ["ai:ready"] });
    await settle(s.orch);
    const path = join(dirOf(s, 1), "stops", `${lastStop(s, 1).stopId}.json`);
    const recorded = "There are unclear points, so work cannot continue.";
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), message: recorded }));

    const view = await snpa(["reply", s.config.runsRoot], { lang: "ja" });
    assert.ok(view.out.includes(recorded), view.all);
    assert.ok(view.out.includes("答えるには"), view.all);

    const wrote = await snpa(["reply", s.config.runsRoot, "issue-1", "resume", "--answer", "b1=最大50"], { lang: "ja" });
    assert.equal(wrote.code, 0, wrote.all);
    await settle(s.orch);
    assert.equal(lastStop(s, 1).message, recorded);
    assert.ok(s.tracker.labelsOf("1").includes("ai:review"));
    assert.ok(s.remoteFile(stateOf(s, 1).branch, "docs/spec/x.md").includes("## 確定事項（Issue #1 / 承認: "));
  });
});
