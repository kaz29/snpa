import type { z } from "zod";
import { t, type Blocker } from "@snpa/common";
import type { AuthEnv } from "./auth.js";
import { askClaude } from "./claude.js";
import { COMMAND_TIMEOUT_MS, type ExecResult, type Sandbox } from "./container.js";
import { clearFindings, loadFindings, saveFindings, toReview, type Finding, type Findings } from "./findings.js";
import { RunFailure, type FlowContext, type Outcome } from "./flow.js";
import { implPrompt, ImplResult, ReviewResult, type ImplPhase } from "./impl-prompts.js";
import { phaseInput, renameAnswered } from "./spec-analysis.js";
import { createRedactor } from "./redact.js";
import { allowedHosts } from "./registries.js";
import type { Stack } from "./stack.js";
import type { CommitPhase, PhaseCommit, WorkTree } from "./work-tree.js";

/* テスト → 実装 → レビューの繰り返し（docs/impl-loop.md） */

const CLAUDE_TIMEOUT_MS: Record<ImplPhase, number> = { test_impl: 60 * 60_000, prod_impl: 60 * 60_000, review: 20 * 60_000 };
/** prod_impl の Claude を起動する回数。1 回目の後は、CLI の確認で失敗したときの修正 */
const PROD_ATTEMPTS = 3;
/** Claude に渡す、コマンドの出力の末尾 */
const OUTPUT_LINES = 200;
const OUTPUT_CHARS = 20_000;
const DIFF_BYTES = 200_000;
/** 実装がテストを変えた差分の上限 */
const TEST_EDITS_BYTES = 50_000;
/** 人が見る要約に入れる、失敗の出力の末尾 */
const FAILURE_CHARS = 2_000;

export interface ImplLoopOptions {
  ctx: FlowContext;
  sandbox: Sandbox;
  tree: WorkTree;
  stack: Stack;
  auth: AuthEnv;
  specText: string;
  conventions?: string;
  /** スタックが差し替えたプロンプト */
  prompt: (phase: ImplPhase) => string | undefined;
  /** AI に変えさせないファイル（指示書） */
  protect: string[];
  log: (message: string) => void;
  warn: (message: string) => void;
  /** 実装がテストと lint を通り、レビューを始める前に呼ぶ */
  onImplemented: () => Promise<void>;
  /** Claude とコマンドの 1 回の実行を打ち切る時間 */
  claudeTimeoutMs?: number;
  commandTimeoutMs?: number;
}

/** CLI が実行したコマンドの結果。Claude に渡す形 */
interface Check {
  command: string;
  ok: boolean;
  exitCode: number | null;
  /** 時間切れなどの補足 */
  note?: string;
  output: string;
}

type Command = "test" | "lint";

export class ImplLoop {
  private previous: Findings | null = null;

  constructor(private readonly o: ImplLoopOptions) {}

  /** 前回までの作業を確かめる。まだ CLI のコミットが無ければ、今あるテストが通ることを確かめる。 */
  async prepare(): Promise<void> {
    const { ctx, tree, log, warn } = this.o;
    const { outputDir, git } = ctx.req;
    if ((await tree.phaseCommits(git.baseSha)).length > 0) {
      try {
        this.previous = loadFindings(outputDir);
      } catch (e) {
        warn(t(`前回の指摘を読めないので、渡さずに続けます: ${(e as Error).message}`, `Cannot read the previous findings, so continuing without them: ${(e as Error).message}`));
      }
      return;
    }
    clearFindings(outputDir); // 今のブランチには無いコードへの指摘
    log(t("実装を始める前に、今あるテストが通るかを確かめます", "Before implementing, checking that the existing tests pass"));
    await this.stage();
    const [test] = await this.check(0, ["test"], { setup: false });
    if (!test!.ok) {
      throw new RunFailure("BASELINE_TESTS_FAILED", t(`実装を始める前から、テストが通りません。直してから再開してください\n${describe(test!)}`, `The tests fail even before implementation. Fix them and then resume\n${describe(test!)}`), false);
    }
  }

  /** レビューで承認されるか、ループの上限か、不明点で止まるまで繰り返す。 */
  async run(): Promise<{ state: "approved"; review: Findings } | Exclude<Outcome, { state: "succeeded" }>> {
    const { ctx, tree } = this.o;
    const { loopStart, maxLoops, resolutions, git } = ctx.req;
    // 前の run の実装があれば、新しいテストが最初から通っても、テストを疑う理由にはならない
    const hadImpl = (await tree.phaseCommits(git.baseSha)).some((c) => c.phase === "prod_impl");
    const blocked = (blockers: Blocker[]) => ({ state: "blocked" as const, blockers: renameAnswered(blockers, resolutions) });
    for (let loop = Math.max(1, loopStart); loop <= maxLoops; loop++) {
      ctx.update({ loop: { current: loop, max: maxLoops } });
      const tests = await ctx.phase("test_impl", () => this.testImpl(loop));
      if (tests.blockers.length > 0) return blocked(tests.blockers);
      const impl = await ctx.phase("prod_impl", () => this.prodImpl(loop, tests.checks));
      if (impl.blockers.length > 0) return blocked(impl.blockers);
      const failed = impl.checks.filter((c) => !c.ok);
      if (failed.length > 0) {
        this.recordFailure(loop, failed);
        continue;
      }
      await this.o.onImplemented();
      const review = await ctx.phase("review", () => this.review(loop, loop === 1 && !hadImpl && tests.passed));
      if (review.blockers.length > 0) return blocked(review.blockers);
      if (review.approved) return { state: "approved", review: this.previous! };
    }
    return { state: "loop_exceeded" };
  }

  private async testImpl(loop: number): Promise<{ blockers: Blocker[]; passed: boolean; checks: Check[] }> {
    const { summary, blockers } = await this.ask("test_impl", ImplResult, { loop, ...this.commands(), previousFindings: this.previous?.findings });
    const reverted = await this.stage();
    // 実装の前なので、失敗するのが普通。合否は問わない
    const checks = blockers.length > 0 ? [] : await this.check(loop, ["test"]);
    await this.commit(loop, "test_impl", summary);
    return { blockers, passed: checks.every((c) => c.ok), checks: [...reverted, ...checks] };
  }

  private async prodImpl(loop: number, before: Check[]): Promise<{ blockers: Blocker[]; checks: Check[] }> {
    const { log, stack } = this.o;
    const summaries: string[] = [];
    let checks = before;
    let blockers: Blocker[] = [];
    for (let attempt = 1; attempt <= PROD_ATTEMPTS; attempt++) {
      if (attempt > 1) log(t(`確認が通らなかったので、修正します（${attempt - 1}/${PROD_ATTEMPTS - 1}）`, `The checks did not pass, so fixing (${attempt - 1}/${PROD_ATTEMPTS - 1})`));
      const result = await this.ask("prod_impl", ImplResult, { loop, ...this.commands(), previousFindings: this.previous?.findings, checks });
      summaries.push(result.summary.trim());
      blockers = result.blockers;
      const reverted = await this.stage();
      if (blockers.length > 0) break;
      checks = [...reverted, ...(await this.check(loop, stack.lint ? ["test", "lint"] : ["test"]))];
      if (checks.every((c) => c.ok)) break;
    }
    if (blockers.length === 0 && checks.some((c) => !c.ok)) summaries.push(t("（テストか lint が通らないままのコミット）", "(committed while tests or lint still fail)"));
    await this.commit(loop, "prod_impl", summaries.join("\n\n"));
    return { blockers, checks };
  }

  private async review(loop: number, testsPassedBeforeImpl: boolean): Promise<{ blockers: Blocker[]; approved: boolean }> {
    const { ctx, tree, stack } = this.o;
    const { baseSha } = ctx.req.git;
    const commits = await tree.phaseCommits(baseSha);
    const diff = await tree.diffSince(baseSha, DIFF_BYTES);
    const { summary, findings, blockers } = await this.ask("review", ReviewResult, {
      loop,
      reviewPoints: stack.reviewPoints,
      previousFindings: this.previous?.findings,
      testsPassedBeforeImpl,
      commits: commits.map((c) => ({ ...c, files: c.files.map((f) => `${f.status} ${f.path}`) })),
      testEditsByImpl: await this.testEdits(commits),
      changedFiles: diff.files,
      diffTruncated: diff.truncated,
      diff: diff.text,
    });
    this.keep({ loop, summary, findings });
    const lastReview = toReview(summary, findings);
    ctx.update({ lastReview });
    ctx.emit({ type: "review_result", loop, ...lastReview });
    return { blockers, approved: lastReview.verdict === "approve" };
  }

  /** テストのコミットで書いたファイルを、その後の実装のコミットで変えた差分。最後の姿だけでは、弱めたことが分からない。 */
  private async testEdits(commits: PhaseCommit[]): Promise<string> {
    const written = new Set<string>();
    let text = "";
    for (const { sha, phase, files } of commits) {
      const edited = files.map((f) => f.path).filter((p) => written.has(p));
      if (phase === "test_impl") for (const f of files) written.add(f.path);
      else if (edited.length > 0) text += await this.o.tree.commitDiff(sha, edited, Math.max(0, TEST_EDITS_BYTES - Buffer.byteLength(text)));
    }
    return text;
  }

  /** テストか lint が通らないまま、修正の回数を使い切った。レビューはしていないので review_result は出さない。 */
  private recordFailure(loop: number, failed: Check[]): void {
    const { ctx, warn } = this.o;
    const summary = t(`テストか lint が通らないため、レビューを省きました（ループ ${loop}）`, `Skipped the review because tests or lint fail (loop ${loop})`);
    warn(summary);
    const finding: Finding = {
      severity: "must", file: "", line: null,
      problem: t(`テストか lint が通らない\n${failed.map(describe).join("\n")}`, `Tests or lint fail\n${failed.map(describe).join("\n")}`),
      suggestion: t("失敗の原因を調べて直す", "Investigate the cause of the failure and fix it"),
    };
    // 前の指摘は、直ったかをまだ確かめていないので残す
    const { findings = [], checksFailed } = this.previous ?? {};
    this.keep({ loop, summary, findings: [finding, ...(checksFailed ? findings.slice(1) : findings)], checksFailed: true });
    ctx.update({ lastReview: toReview(summary, [finding]) });
  }

  private keep(findings: Findings): void {
    this.previous = createRedactor()(findings); // 記録に秘密情報を残さない
    saveFindings(this.o.ctx.req.outputDir, this.previous);
  }

  private commands() {
    const { test, lint, services } = this.o.stack;
    return { testCommand: test, lintCommand: lint, allowHosts: allowedHosts(this.o.stack), services: Object.entries(services).map(([name, { image }]) => ({ name, image })) };
  }

  private ask<T>(phase: ImplPhase, output: z.ZodType<T>, extra: Record<string, unknown>): Promise<T> {
    const { ctx, sandbox, auth, log, specText, conventions, prompt, claudeTimeoutMs } = this.o;
    return askClaude(sandbox, {
      systemPrompt: implPrompt(phase, prompt(phase)),
      input: phaseInput(ctx.req, specText, conventions, extra),
      output,
      access: phase === "review" ? "read" : "edit",
      auth,
      signal: ctx.signal,
      timeoutMs: claudeTimeoutMs ?? CLAUDE_TIMEOUT_MS[phase],
      log,
    });
  }

  /** 残ったプロセスを止めてから、今の内容をコミットの対象にする。使えない設定を戻したら、AI に直させるための失敗を返す。 */
  private async stage(): Promise<Check[]> {
    await this.o.sandbox.restart();
    const reverted = await this.o.tree.stage(this.o.protect);
    if (reverted.length > 0) this.o.warn(t(`変えられないファイル（指示書か CI の定義）を元に戻しました: ${reverted.join(", ")}`, `Restored files that must not be changed (the spec or CI definitions): ${reverted.join(", ")}`));
    const filters = await this.o.tree.revertFilters();
    if (filters.length === 0) return [];
    this.o.warn(t(`filter を使う .gitattributes を元に戻しました: ${filters.join(", ")}`, `Restored .gitattributes files that use a filter: ${filters.join(", ")}`));
    const output = t(
      `次のファイルへの変更は、元に戻しました: ${filters.join(", ")}\nこのリポジトリでは、Git LFS などの filter を使えません。filter を使わない方法にしてください`,
      `Changes to these files were reverted: ${filters.join(", ")}\nFilters such as Git LFS cannot be used in this repository. Use a way that does not need a filter`,
    );
    return [{ command: t(".gitattributes の確認", ".gitattributes check"), ok: false, exitCode: null, note: t("filter は使えません", "filters cannot be used"), output }];
  }

  /** stage した内容でコマンドを実行する。コマンドが作ったものや書き換えは捨てる。 */
  private async check(loop: number, commands: Command[], { setup = true } = {}): Promise<Check[]> {
    const { ctx, sandbox, stack, tree, log } = this.o;
    const limits = { timeoutMs: this.o.commandTimeoutMs ?? COMMAND_TIMEOUT_MS, tailLines: OUTPUT_LINES };
    const results: Check[] = [];
    // AI が依存を変えていれば入れ直す。ロックファイルどおりに入らなければ、テストの失敗と同じく AI に直させる
    const broken = setup ? await sandbox.setup(limits) : null;
    if (broken) {
      log(t(`setup に失敗しました: ${broken.command}`, `setup failed: ${broken.command}`));
      results.push(toCheck(broken.command, broken, limits.timeoutMs));
    } else {
      for (const name of commands) {
        const command = stack[name]!;
        if (name === "test") await sandbox.resetServices(); // Claude や前のテストが残したデータで、合否が変わらないようにする
        const r = await sandbox.exec(command, limits);
        if (name === "test") await sandbox.assertServicesRunning();
        const result = toCheck(command, r, limits.timeoutMs);
        results.push(result);
        // テストの結果は tests_ran だけで伝える。log も出すと、画面に 2 行出る
        if (name === "test") {
          const reason = result.ok ? {} : r.timedOut ? { timedOut: true } : { exitCode: r.code };
          ctx.emit({ type: "tests_ran", loop, ok: result.ok, command, ...reason });
        } else {
          const why = result.note ?? t(`終了コード ${r.code}`, `exit code ${r.code}`);
          log(`${name}: ${result.ok ? t("成功", "passed") : t(`失敗（${why}）`, `failed (${why})`)}: ${command}`);
        }
        if (r.timedOut) await sandbox.restart(); // 残ったプロセスが、次のコマンドの邪魔をしないようにする
      }
    }
    await sandbox.restart();
    await tree.discardUnstaged(sandbox.depDirs);
    return results;
  }

  private async commit(loop: number, phase: CommitPhase, summary: string): Promise<void> {
    const { ctx, tree, log } = this.o;
    const sha = await tree.commitStaged({ issue: ctx.req.issue, loop, phase, summary });
    if (sha) ctx.update({ headSha: sha });
    else log(t(`${phase}: 変更が無いので、コミットしません`, `${phase}: no changes, so not committing`));
  }
}

function toCheck(command: string, r: ExecResult, timeoutMs: number): Check {
  return {
    command,
    ok: r.code === 0 && !r.timedOut,
    exitCode: r.timedOut ? null : r.code,
    note: r.timedOut ? t(`${Math.round(timeoutMs / 1000)} 秒以内に終わらないため打ち切り`, `stopped because it did not finish within ${Math.round(timeoutMs / 1000)} seconds`) : undefined,
    // 切った後だと、切れ目にかかった秘密情報の残りが、伏せられなくなる
    output: createRedactor()(r.tail).slice(-OUTPUT_CHARS),
  };
}

const describe = (c: Check) => {
  const why = c.note ?? t(`終了コード ${c.exitCode}`, `exit code ${c.exitCode}`);
  const output = c.output.slice(-FAILURE_CHARS);
  return t(`${c.command}（${why}）:\n${output}`, `${c.command} (${why}):\n${output}`);
};
