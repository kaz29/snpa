import assert from "node:assert/strict";
import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { blocker, noDocker, sh } from "./container-helpers.js";
import { analysis, github, review, scenario, setUp, should, work } from "./impl-loop-helpers.js";

describe("実装のループ（偽の Claude と実際の Docker）", { skip: noDocker }, () => {
  setUp();

  it("人が先に push していたら、承認でも push せずに止め、blocked なら終わり方を変えない。CI の定義は変えさせない", async () => {
    const s = scenario([analysis, work("mkdir -p .github/workflows; echo evil > .github/workflows/x.yml; touch t1", "s", [blocker])]);
    const other = join(s.root, "other");
    sh("git", ["clone", "-q", "-b", s.req.git.branch, s.origin, other]);
    sh("git", ["-c", "user.name=h", "-c", "user.email=h@h", "commit", "-q", "--allow-empty", "-m", "人の変更"], other);
    sh("git", ["push", "-q"], other);
    const theirs = s.remoteHead();
    await s.go(40);
    assert.deepEqual([s.remoteHead(), s.status().pushedSha], [theirs, null]);
    assert.match(s.events(), /途中までのコミットを push できません/);
    assert.match(s.events(), /元に戻しました: \.github\/workflows\/x\.yml/);
    assert.equal(sh("git", ["ls-tree", "-r", "--name-only", "HEAD", ".github"], s.workdir), "");

    s.script([work("true"), work("touch app"), review()]);
    await s.go(30, { mode: "resume", loopStart: 1 });
    assert.deepEqual([s.status().error!.code, s.remoteHead()], ["PUSH_REJECTED", theirs]);
    s.clean();
  });

  it("承認後に push や PR の作成に失敗したら、再試行は push から続ける。仕切り直しでは、最初から実行して同じ PR に積む", async () => {
    const s = scenario([analysis, work("touch t1"), work("touch app"), review([should])]);
    renameSync(s.origin, `${s.origin}.off`);
    await s.go(10);
    assert.deepEqual([s.status().error!.code, s.status().phase, s.pulls().length], ["PUSH_FAILED", "finalize", 0]);
    assert.equal(s.input(4).testsPassedBeforeImpl, true);
    renameSync(`${s.origin}.off`, s.origin);

    s.script([]);
    const retry = { mode: "resume", loopStart: 1 } as const;
    github.fail("POST", s.repo, { status: 502, message: "落ちている" });
    await s.go(10, retry);
    assert.deepEqual([s.status().error!.code, s.remoteHead(), s.pulls().length], ["PR_FAILED", s.head(), 0]);
    await s.go(0, retry);
    assert.deepEqual([s.calls(), s.pulls().length, s.status().lastReview!.verdict, s.status().pushedSha], [0, 1, "approve", s.head()]);
    assert.match(s.pulls()[0]!.body, /名前が分かりにくい/);
    writeFileSync(join(s.req.outputDir, "events.jsonl"), "");
    await s.go(0, retry); // PR を作った直後に落ちた場合と同じ
    assert.equal(s.pulls().length, 1);
    assert.equal(s.list().some((e) => e.type === "pr_created"), false);

    // 仕切り直しで新しい質問が出たら、回答の後の再開でも前の承認は使わない
    s.script([{ out: { blockers: [blocker] } }]);
    await s.go(40, { mode: "resume" });
    s.script([work("touch t2"), work("touch app2"), review()]);
    await s.go(0, retry);
    assert.deepEqual([s.calls(), s.pulls().length, s.remoteHead(), s.log().length], [3, 1, s.head(), 4]);
    assert.equal(s.input(3).testsPassedBeforeImpl, false, "前の run の実装があれば、テストを疑わせない");
    assert.equal(s.status().pr!.number, s.pulls()[0]!.number);
    s.clean();
  });

  it("承認されても base との差分が無ければ、PR を作らずに止める", async () => {
    const s = scenario([analysis, work("true"), work("true"), review()]);
    await s.go(30);
    assert.deepEqual([s.status().error!.code, github.requests(s.repo)], ["NO_CHANGES", []]);
    s.clean();
  });

  it("途中の Draft PR を開けなくても実装を続け、承認の後に作る", async () => {
    const s = scenario([analysis, work("touch t1"), work("touch app"), review()]);
    github.fail("POST", s.repo, { status: 422, message: "Validation Failed" });
    await s.go(0);
    assert.match(s.events(), /途中の Draft PR を開けません/);
    assert.deepEqual([s.pulls().length, s.status().pr!.number], [1, s.pulls()[0]!.number]);
    assert.match(s.pulls()[0]!.body, /レビューの要約/);
    s.clean();
  });
});
