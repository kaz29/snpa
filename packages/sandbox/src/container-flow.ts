import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { forgetSetup, t, TOKEN_IN_COMMIT } from "@snpa/common";
import { AUTH_ENV, selectAuth } from "./auth.js";
import { askClaude } from "./claude.js";
import { composerCredentials } from "./composer-auth.js";
import { Sandbox } from "./container.js";
import { clearApproval, loadApproval, saveApproval, toReview, type Approval } from "./findings.js";
import { RunFailure, type Flow, type Outcome } from "./flow.js";
import type { PrepareImage } from "./image.js";
import { ImplLoop } from "./impl-loop.js";
import { earlyPullRequestText, ensurePullRequest, noChanges, pullRequestText, selectGitHub, type PullRequestInput } from "./pull-request.js";
import { createRedactor } from "./redact.js";
import { registryTokens } from "./registries.js";
import { checkResolutions, phaseInput, readSpec, renameAnswered, SpecAnalysis, specAnalysisPrompt } from "./spec-analysis.js";
import { loadStackForRun, originLabel } from "./stack.js";
import { NOT_ERASED, resolveIdent, WorkTree, type Ident } from "./work-tree.js";

export interface ContainerFlowOptions {
  /** 利用者のスタックの置き場。省略時は ~/.snpa/stacks */
  stacksDir?: string;
  /** コンテナや docker の出力 */
  onLine: (line: string) => void;
  prepareImage?: PrepareImage;
  /** コミットする人。省略時は、環境変数か workdir の git の設定から決める */
  ident?: Ident;
  /** Claude の 1 回の実行を打ち切る時間 */
  claudeTimeoutMs?: number;
  /** テストなどの 1 回の実行を打ち切る時間 */
  commandTimeoutMs?: number;
  /** push をやり直すまでの時間 */
  pushRetryMs?: number[];
}

/** コンテナを用意し、その中で開発フローを実行する。終わり方によらず、コンテナを消してから戻る。 */
export function containerFlow(opts: ContainerFlowOptions): Flow {
  return async (ctx) => {
    const { req, signal } = ctx;
    const { stack, source, files } = loadStackForRun(opts.stacksDir, req.stack);
    // 書きかけを退避する前に読む。トークンが分からないと、書きかけに含まれるかを調べられない
    const tokens = [...registryTokens(stack), ...composerCredentials(stack).secrets];
    const redactLine = createRedactor();
    const onLine = (line: string) => opts.onLine(redactLine(line));
    const stackFile = (key: keyof typeof files) => (files[key] === undefined ? undefined : readFileSync(files[key], "utf8"));
    const selected = selectAuth(process.env);
    if (!selected) throw new RunFailure("AUTH_MISSING", t(`Claude の認証情報がありません。${AUTH_ENV.join(" か ")} を設定してください`, `Claude credentials are missing. Set ${AUTH_ENV.join(" or ")}`), false);
    const auth = selected;
    const github = selectGitHub(req, process.env);
    const log = (message: string) => ctx.emit({ type: "log", level: "info", message });
    const warn = (message: string) => ctx.emit({ type: "log", level: "warn", message });
    log(t(`スタック ${source.name}: ${originLabel(source)} ${source.dir}`, `Stack ${source.name}: ${originLabel(source)} ${source.dir}`));
    // 時間のかかるコンテナの用意より先に確かめる
    const tree = await WorkTree.open(req.workdir, opts.ident ?? (await resolveIdent(req.workdir)), tokens);
    await tree.checkSpecCommitted(req.specPath);
    /** コミットされなかった変更を残すと、オーケストレーターが人の変更を取り込むときに失敗しうる */
    const stash = async () => {
      const done = await tree.stashLeftovers(t(`snpa: ${req.runId} の書きかけ`, `snpa: unfinished work of ${req.runId}`));
      if (!done) return done;
      forgetSetup(req.outputDir); // setup が作ったファイルも退避したかもしれない
      warn(done === true
        ? t("コミットされていない変更を git stash に退避しました", "Stashed uncommitted changes with git stash")
        : t("コミットされていない変更にレジストリのトークンや Composer の認証情報があるので、退避せずに、すべて捨てました", "The uncommitted changes contain a registry token or Composer credential, so all of them were discarded instead of stashed"));
      if (done === "not-erased") warn(`${NOT_ERASED}: ${req.workdir}`);
      return done;
    };
    // 消せないことを知らせたばかりなら、続けて試さない
    const erased = (await stash()) === "not-erased" ? null : await tree.finishErase();
    if (erased !== null) {
      forgetSetup(req.outputDir); // 前の起動は、変更を捨てた直後に止まったかもしれない
      warn(erased ? t("前に捨てた変更にあったレジストリのトークンや Composer の認証情報を、git の中から消しました", "Erased from git the registry token or Composer credential in changes discarded earlier") : `${NOT_ERASED}: ${req.workdir}`);
    }
    const specText = readSpec(req);
    checkResolutions(req, specText, warn);
    const protect = await tree.specFiles(req.specPath);
    /** 通信の失敗は、間を空けてやり直す */
    const push = async (waits = opts.pushRetryMs ?? [5_000, 20_000]) => {
      for (const wait of [...waits, null]) {
        try {
          const { sha, pushed } = await tree.push(req.git.branch, signal);
          ctx.update({ pushedSha: sha });
          if (pushed) ctx.emit({ type: "pushed", branch: req.git.branch, sha });
          return;
        } catch (e) {
          signal.throwIfAborted();
          if (wait === null || !(e instanceof RunFailure && e.retryable)) throw e;
          warn(t(`${e.message}\n${wait / 1000} 秒後にやり直します`, `${e.message}\nRetrying in ${wait / 1000} seconds`));
          await sleep(wait, undefined, { signal });
        }
      }
    };
    /** この起動で、承認の前の Draft PR を用意したか */
    let opened = false;
    const approved = await approvedBefore();
    if (approved) {
      log(t("この内容は承認済みなので、push から続けます", "This content is already approved, so continuing from push"));
      ctx.update({ lastReview: toReview(approved.review.summary, approved.review.findings) });
      return finalize(approved);
    }
    clearApproval(req.outputDir); // 今回の指示や回答を反映しないまま、後の再試行で使わないようにする
    const result = await runInContainer().finally(async () => {
      // 退避できなくても結果は変えない。次の起動でやり直す
      await stash().catch((e: Error) => warn(t(`書きかけを退避できません: ${e.message}`, `Cannot stash the unfinished work: ${e.message}`)));
    }).catch(async (e) => {
      if (e instanceof RunFailure && e.code === TOKEN_IN_COMMIT) {
        forgetSetup(req.outputDir); // 変更を捨てたので、setup が作ったファイルも消えたかもしれない
        throw e; // push もしない
      }
      await shareProgress();
      throw e;
    });
    if (result.state !== "approved") {
      await shareProgress();
      return result;
    }
    return finalize(result.approval);

    /** 自動の再試行で、前回承認された内容のままなら、それを返す。人の仕切り直し（loopStart が 0）では使わない。 */
    async function approvedBefore(): Promise<Approval | null> {
      if (req.loopStart === 0) return null;
      try {
        const approval = loadApproval(req.outputDir);
        return approval?.headSha === (await tree.head()) ? approval : null;
      } catch (e) {
        warn(t(`前回の承認を確かめられないので、ループからやり直します: ${(e as Error).message}`, `Cannot verify the previous approval, so starting over from the loop: ${(e as Error).message}`));
        return null;
      }
    }

    async function finalize({ review }: Approval): Promise<Outcome> {
      return ctx.phase("finalize", async () => {
        await push();
        const { baseSha, baseBranch, branch, draftPr: draft } = req.git;
        if ((await tree.diffSince(baseSha, 1)).files.length === 0) throw noChanges(`${baseSha}...${branch}`);
        const redact = createRedactor();
        // 本文にするときに文字を足すので、秘密情報は先に伏せる
        const text = redact(pullRequestText(req.issue, redact(review)));
        await openPullRequest({ ...text, branch, baseBranch, draft });
        return { state: "succeeded" };
      });
    }

    async function openPullRequest(input: PullRequestInput): Promise<void> {
      const { number, url, created } = await ensurePullRequest(github, input, signal, warn);
      ctx.update({ pr: { number, url } });
      if (created) ctx.emit({ type: "pr_created", number, url });
      else log(t(`開いている PR を使います: ${url}`, `Using the open PR: ${url}`));
    }

    /**
     * 途中までの作業も人が見られるように push し、実装のコミットがあれば Draft PR を開く（D28、D34）。
     * 失敗しても、実装と終わり方は変えない。中断では猶予が短いので何もしない。
     */
    async function shareProgress(waits?: number[]): Promise<void> {
      if (signal.aborted) return;
      try {
        await push(waits);
      } catch (e) {
        return warn(t(`途中までのコミットを push できません: ${(e as Error).message}`, `Cannot push the commits made so far: ${(e as Error).message}`));
      }
      const { baseSha, baseBranch, branch, draftPr } = req.git;
      if (!draftPr || opened) return; // 承認の前に、普通の PR は開かない
      try {
        if (!(await tree.phaseCommits(baseSha)).some((c) => c.phase === "prod_impl")) return;
        const text = createRedactor()(earlyPullRequestText(req.issue));
        await openPullRequest({ ...text, branch, baseBranch, draft: true, draftOnly: true });
        opened = true;
      } catch (e) {
        warn(t(`途中の Draft PR を開けません: ${(e as Error).message}`, `Cannot open the in-progress draft PR: ${(e as Error).message}`));
      }
    }

    async function runInContainer(): Promise<Outcome | { state: "approved"; approval: Approval }> {
      const sandbox = await Sandbox.start({ req, stack, auth, signal, onLine, log, warn, prepareImage: opts.prepareImage, commandTimeoutMs: opts.commandTimeoutMs });
      try {
        log(t("コンテナの準備ができました", "The container is ready"));
        const conventions = stackFile("conventions");
        const loop = new ImplLoop({
          ctx, sandbox, tree, stack, auth, specText, conventions, protect, log, warn,
          onImplemented: () => shareProgress([]), // 待たせないよう、やり直さない。後で push する機会がある
          prompt: (phase) => stackFile(`prompts.${phase}`),
          claudeTimeoutMs: opts.claudeTimeoutMs, commandTimeoutMs: opts.commandTimeoutMs,
        });
        await loop.prepare();
        if (req.loopStart === 0) {
          const { blockers } = await ctx.phase("spec_analysis", () =>
            askClaude(sandbox, {
              systemPrompt: specAnalysisPrompt(stackFile("prompts.spec_analysis")),
              input: phaseInput(req, specText, conventions),
              output: SpecAnalysis,
              access: "read",
              auth,
              signal,
              timeoutMs: opts.claudeTimeoutMs ?? 20 * 60_000,
              log,
            }),
          );
          if (blockers.length > 0) return { state: "blocked", blockers: renameAnswered(blockers, req.resolutions) };
        } else {
          // 仕様分析は済んでいる。書きかけの実装を見て、再開のたびに新しい質問で止まらないようにする
          log(t(`ループ ${req.loopStart} から再開するため、仕様分析を省きます`, `Resuming from loop ${req.loopStart}, so skipping spec analysis`));
        }
        const result = await loop.run();
        if (result.state !== "approved") return result;
        const approval = { headSha: await tree.head(), review: result.review };
        saveApproval(req.outputDir, createRedactor()(approval));
        return { state: "approved", approval };
      } finally {
        // 消せなくても結果は変えない。残ったものは次の起動で消す
        await sandbox.remove().catch((e: Error) => warn(e.message));
      }
    }
  };
}
