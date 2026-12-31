import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { loadFindings, saveFindings, type Finding } from "../src/findings.js";
import { noDocker, sh } from "./container-helpers.js";
import { analysis, must, review, scenario, setUp, work, write } from "./impl-loop-helpers.js";

describe("実装のループ（偽の Claude と実際の Docker）", { skip: noDocker }, () => {
  setUp();

  it("修正しても通らなければ、コミットしてレビューを省き、前の指摘も残して次のループへ", async () => {
    const s = scenario([analysis, work(write("t/new.sh", "echo だめ; false")), work("touch a1"), work("touch a2"), work("touch a3")]);
    saveFindings(s.req.outputDir, { loop: 9, summary: "", findings: [must] });
    await s.go(20, { maxLoops: 1 });
    assert.equal(s.calls(), 5);
    const last = s.status().lastReview!;
    assert.deepEqual([last.verdict, last.openFindings], ["changes_requested", 1]);
    assert.match(last.summary, /だめ/);
    assert.equal(s.pulls().length, 1, "テストが通らないまま止まっても、実装があれば Draft PR を開く");
    assert.equal(s.list().some((e) => e.type === "review_result"), false);
    assert.match(sh("git", ["log", "-1", "--format=%b"], s.workdir), /通らないまま/);
    assert.equal(loadFindings(s.req.outputDir)!.findings.length, 1, "コミットの無いブランチには、古い指摘を渡さない");

    saveFindings(s.req.outputDir, { loop: 1, summary: "", findings: [must] });
    s.script([work("true"), work("true"), work("true"), work("true")]);
    await s.go(20, { mode: "resume", loopStart: 1, maxLoops: 1 });
    assert.deepEqual(loadFindings(s.req.outputDir)!.findings.map((f) => f.file), ["", "app.sh"]);
    s.clean();
  });

  it("場所の無い指摘も、テストが通らないループをまたいで残す。テストの失敗の記録は溜めない", async () => {
    const whole: Finding = { ...must, file: "", line: null, problem: "全体の作りを直す" };
    const failing = [work(write("t/new.sh", "test -e app")), work("true"), work("true"), work("true")];
    const s = scenario([analysis, work("touch t1"), work("touch a1"), review([whole]), ...failing, ...failing]);
    await s.go(20, { maxLoops: 3 });
    const problems = loadFindings(s.req.outputDir)!.findings.map((f) => f.problem.split("\n")[0]);
    assert.deepEqual(problems, ["テストか lint が通らない", "全体の作りを直す"]);
    assert.equal(s.input(9).previousFindings.length, 2);
    s.clean();
  });

  it("filter を使う .gitattributes はコミットせず、別の方法に直させる", async () => {
    const filter = "echo '*.png filter=lfs' > .gitattributes";
    const s = scenario([analysis, work(`touch t1; ${filter}`), work(`touch app; ${filter}`), work("touch app2"), review()]);
    await s.go(0);
    for (const n of [3, 4]) assert.match(JSON.stringify(s.input(n).checks), /\.gitattributes[^]*filter/);
    assert.equal(sh("git", ["log", "--format=%H", "--", ".gitattributes"], s.workdir), "");
    assert.deepEqual(s.log(), ["test: t (#1)|1", "feat: t (#1)|1"]);
    s.clean();
  });

  it("始める前からテストが通らないか、終わらなければ、Claude を呼ばずに止める", async () => {
    for (const [base, message] of [["echo 元から; false", /元から/], ["sleep 300", /打ち切り/]] as const) {
      const s = scenario([], { files: { "t/base.sh": base }, commandTimeoutMs: 3_000 });
      await s.go(30);
      assert.equal(s.status().error!.code, "BASELINE_TESTS_FAILED");
      assert.match(s.status().error!.message, message);
      assert.equal(s.calls(), 0);
      s.clean();
    }
  });

  it("ロックファイルが変わったら setup をやり直し、失敗は Claude に直させる", async () => {
    const s = scenario([analysis, work("touch t1"), work("echo bad > lock"), work("echo good > lock"), review()], {
      stack: { setup: ["echo run >> /cache/setups; echo 入らない; ! grep -q bad lock"] },
    });
    await s.go(0);
    assert.deepEqual(s.input(4).checks.map((c: { ok: boolean; output: string }) => [c.ok, c.output]), [[false, "入らない"]]);
    s.clean();
  });

  it("別の .git が作られたら、コミットせずに止める", async () => {
    const s = scenario([analysis, work("mkdir -p sub/.git")]);
    await s.go(30);
    assert.deepEqual([s.status().error!.code, s.log()], ["NESTED_GIT", []]);
  });
});
