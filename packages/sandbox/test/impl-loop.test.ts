import assert from "node:assert/strict";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { parseEventsJsonl, type RunRequest } from "@snpa/common";
import { cacheVolume } from "../src/container.js";
import { loadFindings, saveFindings, toReview, type Finding } from "../src/findings.js";
import { inspectClone } from "../src/workspace.js";
import { startFakeGitHub, type FakeGitHub } from "./fake-github.js";
import { blocker, caches, cleanUp, commitAll, ids, noDocker, ok, prepareAnalysis, sh } from "./container-helpers.js";

const must: Finding = { severity: "must", file: "app.sh", line: 3, problem: "上限を超えても通る", suggestion: "確かめる" };
const should: Finding = { ...must, severity: "should", problem: "名前が分かりにくい" };

describe("toReview", () => {
  it("must の有無だけで判定し、一覧を要約に入れる", () => {
    assert.deepEqual(toReview("よい", [should]), { verdict: "approve", openFindings: 0, summary: "よい" });
    assert.deepEqual(toReview("要約", [must, should, { ...must, file: "", line: null, problem: "全体" }]), {
      verdict: "changes_requested", openFindings: 2, summary: "要約\n\n必ず直す指摘:\n- app.sh:3: 上限を超えても通る\n- 全体",
    });
  });
});

/** Claude の 1 回の起動: 作業（シェル）と、返す結果 */
interface Step { run?: string; out: Record<string, unknown> }
const analysis: Step = { out: { blockers: [] } };
const work = (run: string, summary = "s", blockers: unknown[] = []): Step => ({ run, out: { summary, blockers } });
const review = (findings: Finding[] = [], blockers: unknown[] = []): Step => ({ out: { summary: "レビュー", findings, blockers } });

describe("実装のループ（偽の Claude と実際の Docker）", { skip: noDocker }, () => {
  let github: FakeGitHub;
  let repos = 0;
  before(async () => { github = await startFakeGitHub(); });
  after(() => github.close());
  after(cleanUp);

  /** テストは t/ の、lint は lint/ のファイルをすべて実行する */
  const all = (dir: string) => `for f in ${dir}/*.sh; do sh $f || exit 1; done`;
  function scenario(steps: Step[], { stack = {}, files = {}, commandTimeoutMs = 60_000, timeoutMs = 60_000 }: { stack?: Record<string, unknown>; files?: Record<string, string>; commandTimeoutMs?: number; timeoutMs?: number } = {}) {
    const p = prepareAnalysis(ok([]), { stack: { test: all("t"), setup: [], ...stack }, commandTimeoutMs, timeoutMs });
    sh("mkdir", ["-p", join(p.workdir, "t"), join(p.workdir, "lint")]);
    for (const [path, text] of Object.entries({ "t/base.sh": "true", "lint/base.sh": "true", ...files })) writeFileSync(join(p.workdir, path), text);
    commitAll(p.workdir);
    p.req.git.baseSha = sh("git", ["rev-parse", "HEAD"], p.workdir);
    const repo = `r${++repos}`;
    p.req.github = { owner: "o", repo, apiBase: github.apiBase };
    const origin = join(p.root, "origin.git");
    sh("git", ["init", "-q", "--bare", origin]);
    sh("git", ["remote", "add", "origin", origin], p.workdir);
    sh("git", ["push", "-q", "origin", "HEAD"], p.workdir);
    caches.push(cacheVolume(inspectClone(p.workdir), "s"));
    const count = () => Number(existsSync(join(p.workdir, "fake-n")) ? readFileSync(join(p.workdir, "fake-n"), "utf8") : 0);
    let done = 0;
    /** 次の run の台本。前のファイルは消さない（Docker Desktop では、消した直後に同じ名前で作ると失敗することがある） */
    const script = (more: Step[]) => {
      done = count();
      more.forEach(({ run = "", out }, i) => {
        const n = done + i + 1;
        writeFileSync(join(p.workdir, `fake-${n}.out`), JSON.stringify({ is_error: false, structured_output: out }));
        writeFileSync(join(p.workdir, `fake-${n}.sh`), `cd /work\n${run}\ncat /work/fake-${n}.out\n`);
      });
    };
    script(steps);
    return {
      ...p, script, origin, repo,
      pulls: () => github.pulls(repo),
      remoteHead: () => sh("git", ["rev-parse", p.req.git.branch], origin),
      head: () => sh("git", ["rev-parse", "HEAD"], p.workdir),
      /** 実行し、終了コードを確かめる。違えば、理由も表示する */
      go: async (exit: number, over: Partial<RunRequest> = {}) => {
        const code = await p.run(undefined, over);
        assert.equal(code, exit, `終了コード ${code}: ${JSON.stringify(p.status().error)}`);
      },
      /** 以下の n は、最後の台本の何回目の起動か */
      calls: () => count() - done,
      input: (n: number) => JSON.parse(p.got(`input-${done + n}`)),
      arg: (n: number, name: string) => { const a = p.got(`args-${done + n}`).split("\0"); return a[a.indexOf(name) + 1]; },
      log: () => sh("git", ["log", "--reverse", "--format=%s|%(trailers:key=Snpa-Loop,valueonly,separator=%x2C)", `${p.req.git.baseSha}..HEAD`], p.workdir).split("\n").filter(Boolean),
      list: () => parseEventsJsonl(p.events()).events,
      clean: () => {
        assert.equal(sh("git", ["status", "--porcelain"], p.workdir), "");
        assert.deepEqual(ids(p.key, "ps"), []);
      },
    };
  }
  const write = (path: string, text: string) => `echo '${text}' > ${path}`;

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

  it("別の .git が作られたら、コミットせずに止める", async () => {
    const s = scenario([analysis, work("mkdir -p sub/.git")]);
    await s.go(30);
    assert.deepEqual([s.status().error!.code, s.log()], ["NESTED_GIT", []]);
  });
});
