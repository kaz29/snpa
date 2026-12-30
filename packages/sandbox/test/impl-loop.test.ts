import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { loadFindings, toReview } from "../src/findings.js";
import { blocker, noDocker, sh } from "./container-helpers.js";
import { all, analysis, github, must, review, scenario, setUp, should, work, write } from "./impl-loop-helpers.js";

describe("toReview", () => {
  it("must の有無だけで判定し、一覧を要約に入れる", () => {
    assert.deepEqual(toReview("よい", [should]), { verdict: "approve", openFindings: 0, summary: "よい" });
    assert.deepEqual(toReview("要約", [must, should, { ...must, file: "", line: null, problem: "全体" }]), {
      verdict: "changes_requested", openFindings: 2, summary: "要約\n\n必ず直す指摘:\n- app.sh:3: 上限を超えても通る\n- 全体",
    });
  });
});

describe("実装のループ（偽の Claude と実際の Docker）", { skip: noDocker }, () => {
  setUp();

  it("具体例 1: 順調なら、テストと実装を別々にコミットして承認で終わる。テストが作ったものは混ぜない", async () => {
    const s = scenario([
      analysis,
      work(`${write("t/new.sh", "echo x > coverage; echo broken > t/base.sh; test -e app")}; echo 改変 >> spec.md`, "テストを書いた"),
      work("touch app; (while true; do echo x > leftover; sleep 0.05; done) >/dev/null 2>&1 &", "実装した"),
      review([should]),
    ], { stack: { lint: all("lint"), reviewPoints: ["安全"], conventions: "conv.md", prompts: { test_impl: "p.md" } } });
    writeFileSync(join(s.root, "stacks/s/conv.md"), "規約");
    writeFileSync(join(s.root, "stacks/s/p.md"), "独自の進め方");
    await s.go(0);
    const [pull] = s.pulls();
    assert.deepEqual([s.pulls().length, pull!.title, pull!.draft, pull!.base], [1, "t (#1)", true, "main"]);
    assert.match(pull!.body, /^Closes #1\n\n## レビューの要約\nレビュー\n[^]*名前が分かりにくい/);
    assert.doesNotMatch(pull!.body, /コミット|[0-9a-f]{7,} (test|feat):/);
    assert.deepEqual(s.status().pr, { number: pull!.number, url: pull!.html_url });
    assert.doesNotMatch(pull!.body, /実装中です/);
    assert.deepEqual(github.requests(s.repo).map((r) => r.method), ["GET", "POST", "GET", "PATCH"]);
    const order = s.list().flatMap((e) => (e.type === "pr_created" || e.type === "pushed" || e.type === "review_result" ? [e.type] : []));
    assert.deepEqual(order, ["pushed", "pr_created", "review_result"], "レビューの前に開く");
    assert.deepEqual(s.log(), ["test: t (#1)|1", "feat: t (#1)|1"]);
    const files = (rev: string) => sh("git", ["show", "--name-only", "--format=", rev], s.workdir).split("\n");
    assert.deepEqual(files("HEAD~1"), ["t/new.sh"], "指示書への変更は戻す");
    assert.ok(files("HEAD").includes("app"));
    assert.equal(existsSync(join(s.workdir, "coverage")), false);
    assert.match(s.events(), /元に戻しました: spec\.md/);
    assert.equal(s.status().headSha, sh("git", ["rev-parse", "HEAD"], s.workdir));
    assert.deepEqual(s.status().lastReview, { verdict: "approve", openFindings: 0, summary: "レビュー" });
    assert.deepEqual(s.list().flatMap((e) => (e.type === "tests_ran" ? [[e.loop, e.ok]] : [])), [[0, true], [1, false], [1, true]]);
    assert.deepEqual(s.list().flatMap((e) => (e.type === "phase_finished" ? [e.phase] : [])), ["spec_analysis", "test_impl", "prod_impl", "review", "finalize"]);
    assert.deepEqual([s.remoteHead(), s.status().pushedSha], [s.head(), s.head()]);
    assert.equal(s.list().filter((e) => e.type === "pushed").length, 1);
    s.clean();

    for (const n of [2, 3]) assert.deepEqual([s.arg(n, "--tools"), s.arg(n, "--permission-mode"), s.arg(n, "--setting-sources")], ["Read,Grep,Glob,Edit,Write,Bash", "bypassPermissions", ""]);
    assert.deepEqual([s.arg(4, "--tools"), s.arg(4, "--permission-mode")], ["Read,Grep,Glob", "dontAsk"]);
    assert.match(s.got("env-3"), /^BASH_MAX_TIMEOUT_MS=1800000$/m);
    assert.doesNotMatch(s.got("env-3"), /dummy-/);
    assert.match(s.arg(2, "--system-prompt")!, /テストを書く担当者[^]*独自の進め方$/);
    assert.deepEqual([s.input(2).conventions, s.input(2).specText], ["規約", "上限を付ける"]);
    assert.equal(s.input(3).checks[0].ok, false, "test_impl の後のテストの結果を渡す");
    const r = s.input(4);
    assert.deepEqual([r.reviewPoints, r.testsPassedBeforeImpl, r.diffTruncated, r.testEditsByImpl], [["安全"], false, false, ""]);
    assert.match(r.diff, /^\+\+\+ b\/app$|b\/app/m);
    assert.deepEqual(r.commits.map((c: { phase: string; loop: string }) => [c.phase, c.loop]), [["test_impl", "1"], ["prod_impl", "1"]]);
    assert.ok(r.changedFiles.includes("A t/new.sh"));
  });

  it("具体例 2: CLI の確認で落ちたら、出力を渡して直させる。通ってから 1 回だけコミットする", async () => {
    const s = scenario([
      analysis,
      work(write("t/new.sh", "echo app が無い; test -e app")),
      work(write("lint/new.sh", "echo 書式が違う; test -e formatted"), "1 回目"),
      work("touch app", "2 回目"),
      work("touch formatted", "3 回目"),
      review(),
    ], { stack: { lint: all("lint") } });
    await s.go(0);
    assert.deepEqual(s.input(4).checks.map((c: { ok: boolean; output: string }) => [c.ok, c.output]), [[false, "app が無い"], [false, "書式が違う"]]);
    assert.deepEqual(s.input(5).checks.map((c: { ok: boolean }) => c.ok), [true, false]);
    assert.equal(s.log().length, 2);
    assert.match(sh("git", ["log", "-1", "--format=%b"], s.workdir), /1 回目\n\n2 回目\n\n3 回目/);
    s.clean();
  });

  it("具体例 3: must があれば次のループへ。指摘と、実装がテストを変えた差分を渡す", async () => {
    const s = scenario([
      analysis,
      work(write("t/new.sh", "test -e app && test -e strict")),
      work(`touch app; ${write("t/new.sh", "test -e app")}`),
      review([must, { ...must, problem: "テストが弱い" }]),
      work(write("t/new.sh", "test -e app && test -e strict")),
      work("touch strict"),
      review(),
    ]);
    await s.go(0);
    assert.equal(s.status().loop.current, 2);
    assert.match(s.input(4).testEditsByImpl, /^-test -e app && test -e strict$/m);
    for (const n of [5, 6, 7]) assert.equal(s.input(n).previousFindings.length, 2);
    assert.deepEqual(s.log(), ["test: t (#1)|1", "feat: t (#1)|1", "test: t (#1)|2", "feat: t (#1)|2"]);
    assert.deepEqual(s.list().flatMap((e) => (e.type === "review_result" ? [[e.loop, e.verdict, e.openFindings]] : [])), [[1, "changes_requested", 2], [2, "approve", 0]]);
    s.clean();
  });

  it("具体例 4: ループの途中で落ちたら書きかけは stash へ。仕様分析と最初のテストを省き、指摘を渡して同じループからやり直す", async () => {
    const s = scenario([
      analysis, work("touch t1"), work("touch app"), review([must]), work("touch t2"),
      { run: "echo 途中 > half; echo crash; exit 1", out: {} },
    ]);
    await s.go(10);
    assert.deepEqual([s.status().error!.code, s.status().loop.current], ["CLAUDE_FAILED", 2]);
    assert.match(sh("git", ["stash", "show", "--include-untracked", "--name-only"], s.workdir), /half/);
    s.clean();

    s.script([work("true"), work("touch fixed"), review()]);
    writeFileSync(join(s.req.outputDir, "events.jsonl"), "");
    await s.go(0, { mode: "resume", loopStart: 2 });
    assert.deepEqual(s.input(1).previousFindings, [must]);
    assert.equal(s.list().some((e) => e.type === "tests_ran" && e.loop === 0), false);
    assert.deepEqual(s.log().slice(2), ["test: t (#1)|2", "feat: t (#1)|2"], "変更の無いフェーズはコミットしない");
  });

  it("具体例 5: どのフェーズの不明点でも、書いたところまでコミットして blocked になる", async () => {
    const answered = { mode: "resume" as const, loopStart: 1, resolutions: [{ blockerId: "max", answer: "50", approvedBy: "kaz29" }] };
    const s = scenario([analysis, work("touch t1", "s", [blocker])]);
    await s.go(40);
    assert.deepEqual([s.status().phase, s.status().loop.current, s.log().length], ["test_impl", 1, 1]);
    assert.deepEqual(github.requests(s.repo), [], "実装のコミットが無ければ PR を作らない");
    assert.deepEqual([s.remoteHead(), s.status().pushedSha], [s.head(), s.head()], "止まっても push する");

    s.script([work("true"), work("touch half", "s", [blocker])]);
    sh("git", ["config", "remote.origin.pushurl", join(s.root, "none.git")], s.workdir);
    await s.go(40, answered);
    assert.deepEqual([s.status().phase, s.status().blockers.map((b) => b.id), s.log().length], ["prod_impl", ["max-2"], 2]);
    assert.match(s.events(), /0 秒後にやり直します[^]*途中までのコミットを push できません/, "届かなければやり直し、だめでも終わり方は変えない");
    sh("git", ["config", "--unset", "remote.origin.pushurl"], s.workdir);

    s.script([work("true"), work("true"), review([must], [blocker])]);
    await s.go(40, answered);
    assert.equal(s.status().phase, "review");
    assert.deepEqual(loadFindings(s.req.outputDir)!.findings, [must], "指摘も残す");
    assert.deepEqual([s.pulls().length, s.pulls()[0]!.draft, s.status().pr!.number], [1, true, s.pulls()[0]!.number], "承認の前でも Draft PR がある");
    assert.match(s.pulls()[0]!.body, /^Closes #1\n\n実装中です/);
    s.clean();
  });

  it("具体例 6: 上限でも must が残れば loop_exceeded", async () => {
    const s = scenario([analysis, work("touch t1"), work("touch app"), review([must])]);
    await s.go(20, { maxLoops: 1 });
    assert.equal(s.status().lastReview!.openFindings, 1);
    assert.match(s.status().lastReview!.summary, /app\.sh:3: 上限を超えても通る/);
    s.clean();
  });
});
