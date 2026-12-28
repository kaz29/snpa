import assert from "node:assert/strict";
import { existsSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readStatus } from "@snpa/common";
import { describe, it } from "node:test";
import { attemptsOf, body, closings, dirOf, lastStop, receiptOf, reply, requestOf, settle, sh, sleep, stateOf, switchScenario, type Setup } from "./helpers.js";
import { assertContract, type E2eTarget } from "./targets.js";

/** 相手（偽 sandbox か実 CLI）によらず成り立つ e2e。相手に固有のことは、それぞれのテストに書く */
export const defineE2e = (target: E2eTarget) => describe(`orchestrator e2e（実git・実プロセス・${target.name}）`, { concurrency: target.concurrency }, () => {
  /** テストが終わったら、sandbox の出力が契約どおりかも確かめる */
  const test = (name: string, body: (setup: E2eTarget["setup"]) => Promise<void>) =>
    it(name, { timeout: target.timeoutMs }, async () => {
      const made: Setup[] = [];
      try {
        await body((...args) => {
          const s = target.setup(...args);
          made.push(s);
          return s;
        });
        for (const s of made) assertContract(s, target.secrets);
      } finally {
        made.forEach((s) => target.teardown(s));
      }
    });

  test("正常系: ready → 実行 → PR完了で ai:review", async (setup) => {
    const s = setup();
    s.tracker.add({ number: 1, title: "[ok] 検索", body, labels: ["ai:ready"] });
    await settle(s.orch);
    assert.deepEqual(s.tracker.labelsOf("1"), ["ai:review"]);
    assert.ok(s.tracker.lastComment("1")!.body.includes(readStatus(join(dirOf(s, 1), "out"))!.pr!.url));
    assert.match(s.remoteFile("ai/issue-1", "impl/1.txt"), /implemented issue 1/); // 作業ブランチにコミットが積まれる
    // 設定の git.userName / userEmail が、sandbox のコミットにも使われる
    const work = join(s.config.runsRoot, "issue-1", "work");
    assert.equal(sh(work, "log", "-1", "--format=%an <%ae> %cn"), `${s.config.git.userName} <${s.config.git.userEmail}> ${s.config.git.userName}`);
    // main は汚れない
    assert.throws(() => s.remoteFile("main", "impl/1.txt"));
  });

  test("repo.baseBranch が main 以外なら、そのブランチから作業ブランチを作り request.json に渡す（K1）", async (setup) => {
    const s = setup({}, { repo: { baseBranch: "develop" } });
    // develop にだけあるコミットを積み、main と区別できるようにする
    const seed = join(s.root, "seed");
    writeFileSync(join(seed, "develop-only.txt"), "develop\n");
    sh(seed, "add", ".");
    sh(seed, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "develop only");
    sh(seed, "push", "origin", "HEAD:develop");
    const developSha = sh(seed, "rev-parse", "HEAD");

    s.tracker.add({ number: 14, title: "[ok]", body, labels: ["ai:ready"] });
    await settle(s.orch);
    assert.deepEqual(s.tracker.labelsOf("14"), ["ai:review"]);
    const req = JSON.parse(readFileSync(join(s.config.runsRoot, "issue-14", "out", "request.json"), "utf8"));
    assert.equal(req.git.baseBranch, "develop");
    assert.equal(req.git.baseSha, developSha);
    assert.deepEqual(req.github, { owner: "o", repo: s.config.repo.name, apiBase: s.config.repo.apiBase });
    assert.equal(s.remoteFile("ai/issue-14", "develop-only.txt"), "develop\n");
    assert.throws(() => s.remoteFile("main", "develop-only.txt"));
  });

  test("ループ上限超過: ai:loop-exceeded とレビューの要約", async (setup) => {
    const s = setup();
    s.tracker.add({ number: 2, title: "[loop]", body, labels: ["ai:ready"] });
    await settle(s.orch);
    assert.deepEqual(s.tracker.labelsOf("2"), ["ai:loop-exceeded"]);
    assert.equal(lastStop(s, 2).kind, "loop_exceeded");
    assert.match(lastStop(s, 2).message, /上限（5回）/);
    assert.match(lastStop(s, 2).lastReview!.summary, /指摘が解消しない/);
  });

  test("ready の付け直しは、ループを最初から数え直して再開する（#3）", async (setup) => {
    const s = setup();
    s.tracker.add({ number: 60, title: "[loop]", body, labels: ["ai:ready"] });
    await settle(s.orch);
    assert.equal(requestOf(s, 60).mode, "new");
    assert.equal(requestOf(s, 60).loopStart, 0);
    switchScenario(s, 60, "[ok]");
    s.tracker.humanLabels("60", "ai:ready");
    await settle(s.orch);
    assert.deepEqual(s.tracker.labelsOf("60"), ["ai:review"]);
    assert.equal(requestOf(s, 60).mode, "resume");
    assert.equal(requestOf(s, 60).loopStart, 0);
  });

  test("ブロッカー解消後の再開は、ループ番号を引き継ぐ（#3）", async (setup) => {
    const s = setup();
    s.tracker.add({ number: 61, title: "[loop_blocked]", body, labels: ["ai:ready"] });
    await settle(s.orch);
    reply(s, 61);
    await settle(s.orch);
    assert.deepEqual(s.tracker.labelsOf("61"), ["ai:review"]);
    assert.equal(requestOf(s, 61).loopStart, 3);
  });

  test("自動再試行は、続けて落ちてもループ番号を引き継ぐ（#3）", async (setup) => {
    const s = setup({ maxRetries: 2 });
    s.tracker.add({ number: 62, title: "[loop_crash]", body, labels: ["ai:ready"] });
    await settle(s.orch);
    assert.deepEqual(s.tracker.labelsOf("62"), ["ai:review"]);
    assert.equal(attemptsOf(s, 62), 3);
    assert.equal(requestOf(s, 62).loopStart, 3);
  });

  test("途中で maxLoops を下げても、loopStart は上限を超えない（#3）", async (setup) => {
    const s = setup();
    s.tracker.add({ number: 63, title: "[loop_blocked]", body, labels: ["ai:ready"] });
    await settle(s.orch);
    s.config.maxLoops = 2;
    reply(s, 63);
    await settle(s.orch);
    assert.deepEqual(s.tracker.labelsOf("63"), ["ai:review"]);
    assert.equal(requestOf(s, 63).loopStart, 2);
  });

  test("仕切り直しの保存後、起動前に落ちても、古いループ番号を引き継がない（#3）", async (setup) => {
    const s = setup();
    s.tracker.add({ number: 64, title: "[loop]", body, labels: ["ai:ready"] });
    await settle(s.orch);
    switchScenario(s, 64, "[ok]");
    s.tracker.humanLabels("64", "ai:ready");
    // ラベル変更で止まったまま落ちた想定（以後この orch は使わない）
    const setLabels = s.tracker.setLabels;
    s.tracker.setLabels = () => new Promise(() => {});
    void s.orch.tick();
    while (stateOf(s, 64).status !== "running") await sleep(20);
    s.tracker.setLabels = setLabels;

    s.tracker.issues.get("64")!.labels = ["ai:running"];
    const orch2 = s.make();
    orch2.recover();
    await settle(orch2);
    assert.deepEqual(s.tracker.labelsOf("64"), ["ai:review"]);
    assert.equal(requestOf(s, 64).loopStart, 0);
  });

  test("一時的失敗は再試行して成功する", async (setup) => {
    const s = setup();
    s.tracker.add({ number: 5, title: "[flaky]", body, labels: ["ai:ready"] });
    await settle(s.orch);
    assert.deepEqual(s.tracker.labelsOf("5"), ["ai:review"]);
    assert.equal(attemptsOf(s, 5), 2);
  });

  test("再試行可否が不明な失敗（最終状態を書かずに終了）は再試行する（K4）", async (setup) => {
    const s = setup();
    s.tracker.add({ number: 50, title: "[crash]", body, labels: ["ai:ready"] });
    await settle(s.orch);
    assert.deepEqual(s.tracker.labelsOf("50"), ["ai:review"]);
    assert.equal(attemptsOf(s, 50), 2);
  });

  test("再試行しない失敗は、1 回で ai:failed（K4）", async (setup) => {
    const s = setup();
    s.tracker.add({ number: 51, title: "[fatal]", body, labels: ["ai:ready"] });
    await settle(s.orch);
    assert.deepEqual(s.tracker.labelsOf("51"), ["ai:failed"]);
    assert.equal(attemptsOf(s, 51), 1);
  });

  test("無応答は強制終了され、再試行上限で ai:failed", async (setup) => {
    const s = setup({
      maxRetries: 0,
      sandbox: { stallTimeoutMs: target.stallTimeoutMs, killGraceMs: 300 },
    });
    s.tracker.add({ number: 6, title: "[stall]", body, labels: ["ai:ready"] });
    await settle(s.orch);
    assert.deepEqual(s.tracker.labelsOf("6"), ["ai:failed"]);
    assert.match(lastStop(s, 6).message, /無応答/);
  });

  test("依存issueが未完了なら着手せず、閉じたら着手する", async (setup) => {
    const s = setup();
    s.tracker.add({ number: 8, title: "dep" });
    s.tracker.add({ number: 7, title: "[ok]", body: body + "blocked by #8\n", labels: ["ai:ready"] });
    await settle(s.orch);
    assert.deepEqual(s.tracker.labelsOf("7"), ["ai:ready"]);
    s.tracker.issues.get("8")!.state = "closed";
    await settle(s.orch);
    assert.deepEqual(s.tracker.labelsOf("7"), ["ai:review"]);
  });

  test("依存issueを取得できなければ、その issue だけ待たせ、ほかの issue には着手する", async (setup) => {
    const s = setup();
    // #99 は無いので取得に失敗する。先に並ぶ #10 で tick が止まると、#11 に着手できない
    s.tracker.add({ number: 10, title: "[ok]", body: body + "blocked by #99\n", labels: ["ai:ready"] });
    s.tracker.add({ number: 11, title: "[ok]", body, labels: ["ai:ready"] });
    await settle(s.orch);
    assert.deepEqual(s.tracker.labelsOf("10"), ["ai:ready"]);
    assert.deepEqual(s.tracker.labelsOf("11"), ["ai:review"]);
    // 取得できるようになり、閉じていれば着手する
    s.tracker.add({ number: 99, title: "dep", state: "closed" });
    await settle(s.orch);
    assert.deepEqual(s.tracker.labelsOf("10"), ["ai:review"]);
  });

  test("spec: の行が無い issue は、本文を指示書としてコミットして実装する（#154）", async (setup) => {
    const s = setup();
    s.tracker.add({ number: 9, title: "[ok]", body: "上限は 50 件。\r\n<!-- 記入の説明 -->\r\n", labels: ["ai:ready"] });
    await settle(s.orch);
    assert.deepEqual(s.tracker.labelsOf("9"), ["ai:review"]);
    assert.equal(requestOf(s, 9).specPath, "docs/specs/issue-9.md");
    assert.equal(s.remoteFile("ai/issue-9", "docs/specs/issue-9.md"), "上限は 50 件。\n");
    assert.match(s.remoteFile("ai/issue-9", "impl/9.txt"), /implemented/);
    assert.throws(() => s.remoteFile("main", "docs/specs/issue-9.md"));
  });

  test("本文を指示書にした run も、質問への回答を追記して再開する（#154）", async (setup) => {
    const s = setup();
    s.tracker.add({ number: 8, title: "[blocked]", body: "検索を作る。", labels: ["ai:ready"] });
    await settle(s.orch);
    assert.deepEqual(s.tracker.labelsOf("8"), ["ai:blocked"]);
    reply(s, 8);
    await settle(s.orch);
    assert.deepEqual(s.tracker.labelsOf("8"), ["ai:review"]);
    assert.match(s.remoteFile("ai/issue-8", "docs/specs/issue-8.md"), /^検索を作る。\n\n\n## 確定事項（Issue #8 /);
  });

  test("本文が空か、spec: の行を読めない issue は needs-human に回す", async (setup) => {
    const s = setup();
    s.tracker.add({ number: 5, title: "[ok]", body: "<!-- 記入の説明 -->\n", labels: ["ai:ready"] });
    s.tracker.add({ number: 6, title: "[ok]", body: "説明\nspec: docs/spec/x y.md\n", labels: ["ai:ready"] });
    await settle(s.orch);
    for (const n of [5, 6]) assert.deepEqual(s.tracker.labelsOf(String(n)), ["ai:needs-human"]);
    assert.match(lastStop(s, 5).message, /本文が空/);
    assert.match(lastStop(s, 6).message, /spec:/);
  });

  test("spec がリポジトリの外を指す issue は needs-human に回し、外のファイルに触れない（K9）", async (setup) => {
    const s = setup();
    const secret = join(s.root, "secret.txt");
    writeFileSync(secret, "TOP SECRET\n");
    s.tracker.add({ number: 20, title: "[blocked]", body: "spec: ../../../secret.txt\n", labels: ["ai:ready"] });
    s.tracker.add({ number: 21, title: "[blocked]", body: "spec: .git/config\n", labels: ["ai:ready"] });
    await settle(s.orch);
    for (const id of ["20", "21"]) {
      assert.deepEqual(s.tracker.labelsOf(id), ["ai:needs-human"]);
      assert.match(lastStop(s, Number(id)).message, /相対パス/);
    }
    assert.equal(s.proposer.calls, 0);
    assert.equal(readFileSync(secret, "utf8"), "TOP SECRET\n");
  });

  test("spec がシンボリックリンク経由で外を指す場合は、読まず、回答も反映しない（K9）", async (setup) => {
    const s = setup();
    const secret = join(s.root, "secret.txt");
    writeFileSync(secret, "TOP SECRET\n");
    // リポジトリに外を指すシンボリックリンクを置く（sandbox 側がコミットしうる）
    const remote = s.config.repo.cloneUrl;
    const w = join(s.root, "evil");
    sh(s.root, "clone", remote, w);
    symlinkSync(secret, join(w, "docs/spec/link.md"));
    sh(w, "add", ".");
    sh(w, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "link");
    sh(w, "push", "origin", "HEAD:main");

    s.tracker.add({ number: 22, title: "[blocked]", body: "spec: docs/spec/link.md\n", labels: ["ai:ready"] });
    await settle(s.orch);
    if (target.readsSpec) {
      // sandbox が先に気づく
      assert.deepEqual(s.tracker.labelsOf("22"), ["ai:failed"]);
      assert.match(lastStop(s, 22).message, /workdir の外を指しています/);
    } else {
      assert.deepEqual(s.tracker.labelsOf("22"), ["ai:blocked"]);
      const replyId = reply(s, 22);
      await settle(s.orch);
      assert.match(receiptOf(s, 22, replyId)!.reason!, /リポジトリの外.*指しているため/);
      assert.deepEqual(closings(s, 22), [null], "停止は未解決のまま残る");
    }
    assert.equal(s.proposer.calls, 0, "外のファイルを提案 AI に渡さない");
    for (const c of s.tracker.comments.get("22") ?? []) assert.doesNotMatch(c.body, /TOP SECRET/);
    assert.equal(readFileSync(secret, "utf8"), "TOP SECRET\n");
  });

  test("一覧の反映が遅れて ai:ready が残って見えても、二重に着手しない", async (setup) => {
    const s = setup();
    s.tracker.add({ number: 14, title: "[loop]", body, labels: ["ai:ready"] });
    s.tracker.add({ number: 15, title: "[ok]", body, labels: ["ai:ready"] });
    s.tracker.add({ number: 16, title: "[ok]", body: "spec:", labels: ["ai:ready"] });
    for (const id of ["14", "15", "16"]) s.tracker.freezeInList(id);
    await settle(s.orch);
    await settle(s.orch);
    assert.equal(attemptsOf(s, 14), 1);
    assert.deepEqual(closings(s, 14), [null], "停止は restarted で閉じられない");
    assert.deepEqual(s.tracker.labelsOf("14"), ["ai:loop-exceeded"]);
    assert.equal(attemptsOf(s, 15), 1);
    assert.deepEqual(s.tracker.labelsOf("15"), ["ai:review"]);
    assert.deepEqual(s.tracker.labelsOf("16"), ["ai:needs-human"]);
  });

  test("一覧にあっても、閉じられた issue には着手しない", async (setup) => {
    const s = setup();
    const issue = s.tracker.add({ number: 17, title: "[ok]", body, labels: ["ai:ready"] });
    s.tracker.freezeInList("17");
    issue.state = "closed";
    await settle(s.orch);
    assert.equal(existsSync(dirOf(s, 17)), false);
  });

  test("着手前の issue の取得に失敗しても、他の issue は着手し、次の tick でやり直す", async (setup) => {
    const s = setup();
    for (const n of [18, 19]) s.tracker.add({ number: n, title: "[ok]", body, labels: ["ai:ready"] });
    s.tracker.failNext("getIssue", 1);
    await s.orch.tick();
    assert.deepEqual(s.tracker.labelsOf("18"), ["ai:ready"]);
    assert.deepEqual(s.tracker.labelsOf("19"), ["ai:running"]);
    await settle(s.orch);
    for (const n of ["18", "19"]) assert.deepEqual(s.tracker.labelsOf(n), ["ai:review"]);
  });

  test("同時実行数の上限を守る", async (setup) => {
    const s = setup({ concurrency: 1 });
    for (const n of [11, 12, 13]) s.tracker.add({ number: n, title: "[ok]", body, labels: ["ai:ready"] });
    await s.orch.tick();
    assert.equal(s.orch.runningCount, 1);
    await settle(s.orch);
    for (const n of [11, 12, 13]) assert.deepEqual(s.tracker.labelsOf(String(n)), ["ai:review"]);
  });

  test("再起動復旧: 実行中に落ちても state.json から再開する", async (setup) => {
    const s = setup();
    const issue = s.tracker.add({ number: 20, title: "[hang]", body, labels: ["ai:ready"] });
    await s.orch.tick(); // 終わらないまま動き続ける
    while (!existsSync(join(s.config.runsRoot, "issue-20", "out", "status.json"))) await sleep(50);
    s.orch.shutdown(); // 落ちた想定（子プロセスを止める）
    while (s.orch.runningCount > 0) {
      await s.orch.tick();
      await sleep(40);
    }
    assert.deepEqual(s.tracker.labelsOf("20"), ["ai:running"]); // ラベルは running のまま残る

    switchScenario(s, 20, "[ok]"); // 原因が直った想定
    const orch2 = s.make(); // 新プロセス
    orch2.recover();
    await settle(orch2);
    assert.deepEqual(s.tracker.labelsOf("20"), ["ai:review"]);
  });
});
