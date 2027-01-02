/**
 * テスト用の偽 sandbox CLI。契約（request.json → status.json / events.jsonl / 終了コード）だけを実装する。
 * タイトルの {status:<壊し方>} は最終状態の、{always:<壊し方>} は実行中も含むすべての status.json を書き換える（版が混ざった想定）。
 * 壊し方: phase | state | kind（知らない値）| broken（JSON でない）| none（消す）| extra（知らない項目を足すだけ。読める）
 * issue タイトルの [scenario] で挙動を切り替える: ok | loop | blocked | blocked_empty | cancelled | flaky | crash | fatal | fatal10 | stall | hang | slow_stop | stop | stop_ok | stop_blocked | stop_fail | partial_fatal | partial_cancelled | partial_token | loop_blocked | loop_crash | gate | blocked_gate | no_pr | other_pr
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { EXIT_CODES, JsonlEventWriter, RunEvent, RunRequest, SCHEMA_VERSION, Status, writeStatusAtomic } from "@snpa/common";

const [command, option, path] = process.argv.slice(2);
if (command === "clean" && option === "--output-dir") {
  // 呼ばれたことを run のディレクトリに記録する。clean-fail があれば失敗する
  const dir = dirname(path!);
  appendFileSync(join(dir, "clean.log"), "clean\n");
  process.exit(existsSync(join(dir, "clean-fail")) ? EXIT_CODES.failed_retryable : 0);
}
if (command !== "run" || option !== "--request") throw new Error(`想定外の引数: ${process.argv.slice(2).join(" ")}`);

const req = RunRequest.parse(JSON.parse(readFileSync(path!, "utf8")));
const scenario = /\[(\w+)\]/.exec(req.issue.title)?.[1] ?? "ok";
const out = req.outputDir;
mkdirSync(out, { recursive: true });

const git = (...a: string[]) =>
  execFileSync("git", ["-c", "user.name=fake-sandbox", "-c", "user.email=fake@localhost", ...a], { cwd: req.workdir, encoding: "utf8" }).trim();

const now = () => new Date().toISOString();
const events = new JsonlEventWriter({ path: join(out, "events.jsonl"), runId: req.runId, schema: RunEvent });
const emit = (e: { type: string } & Record<string, unknown>) => events.emit(e);

const attemptFile = join(out, "attempt.txt");
const attempt = (existsSync(attemptFile) ? Number(readFileSync(attemptFile, "utf8")) : 0) + 1;
writeFileSync(attemptFile, String(attempt));

const startedAt = now();
const tamper = /\{(status|always):(\w+)\}/.exec(req.issue.title);
/** 契約どおりに書いた status.json を、新しい版の CLI が書いたものなどに置き換える */
function tamperStatus(how: string): void {
  const path = join(out, "status.json");
  if (how === "none") return rmSync(path);
  if (how === "broken") return writeFileSync(path, "{");
  const s = JSON.parse(readFileSync(path, "utf8"));
  if (how === "phase") s.phase = "deploy";
  if (how === "state") s.state = "paused";
  if (how === "kind") s.blockers[0].kind = "new_kind";
  if (how === "extra") {
    for (const o of [s, s.loop, s.pr, s.error, s.lastReview, ...s.blockers]) if (o) o.addedLater = { value: 1 };
  }
  writeFileSync(path, JSON.stringify(s));
}
const writeStatus = (p: Partial<Status> & Pick<Status, "state" | "exitCode">) => {
  const finished = p.state !== "running";
  const head = git("rev-parse", "HEAD");
  writeStatusAtomic(out, {
    schemaVersion: SCHEMA_VERSION,
    runId: req.runId,
    phase: null,
    loop: { current: req.loopStart, max: req.maxLoops },
    branch: req.git.branch,
    headSha: head,
    pushedSha: null,
    pr: null,
    blockers: [],
    lastReview: null,
    startedAt,
    updatedAt: now(),
    finishedAt: finished ? now() : null,
    heartbeatAt: now(),
    error: null,
    artifacts: { eventsLog: "events.jsonl" },
    ...p,
  });
  if (tamper && (tamper[1] === "always" || finished)) tamperStatus(tamper[2]!);
};

emit({ type: "run_started", stack: req.stack, maxLoops: req.maxLoops });
writeStatus({ state: "running", exitCode: null, phase: "spec_analysis" });

switch (scenario) {
  case "hang": // 偽 sandbox では stall と同じ。実 CLI は、hang では heartbeat を書き続ける
  case "stall":
    // 無応答を再現: 以降 status/events を更新せず居座る（SIGTERM で終了する）
    setInterval(() => {}, 1_000_000);
    setTimeout(() => process.exit(1), 20_000); // 取り残し防止
    break;

  case "slow_stop": // 1 回目は居座り、SIGTERM の後始末に時間がかかる。同時に動いていないことを lifecycle.log で確かめる
    // 記録を見た側がすぐ SIGTERM を送っても取りこぼさないよう、記録より先に登録する
    process.on("SIGTERM", () =>
      setTimeout(() => {
        appendFileSync(join(out, "lifecycle.log"), `end ${attempt}\n`);
        process.exit(EXIT_CODES.cancelled);
      }, 1_500),
    );
    appendFileSync(join(out, "lifecycle.log"), `start ${attempt}\n`);
    if (attempt > 1) finishOk();
    setTimeout(() => process.exit(1), 30_000); // 取り残し防止
    break;

  case "stop": // 1 回目はコミットを push せずに居座り、SIGTERM で終わる。後ろの語は、SIGTERM と重なった結果
  case "stop_ok":
  case "stop_blocked":
  case "stop_fail":
    if (attempt > 1) finishOk();
    process.on("SIGTERM", () => {
      if (scenario === "stop_ok") finishOk();
      if (scenario === "stop_blocked") finishBlocked();
      if (scenario === "stop_fail") process.exit(1);
      writeStatus({ state: "cancelled", exitCode: EXIT_CODES.cancelled });
      process.exit(EXIT_CODES.cancelled);
    });
    commitPartial();
    appendFileSync(join(out, "lifecycle.log"), `start ${attempt}\n`);
    setTimeout(() => process.exit(1), 30_000); // 取り残し防止
    break;

  case "partial_fatal": // 1 回目はコミットを push せずに終わる（再試行しない失敗か、中断）
  case "partial_cancelled":
  case "partial_token": {
    if (attempt > 1) finishOk();
    commitPartial();
    if (scenario === "partial_cancelled") {
      writeStatus({ state: "cancelled", exitCode: EXIT_CODES.cancelled });
      process.exit(EXIT_CODES.cancelled);
    }
    const error = scenario === "partial_token" ? { code: "TOKEN_IN_COMMIT", message: "トークンがあります" } : { code: "BAD_CONFIG", message: "設定が不正" };
    writeStatus({ state: "failed", exitCode: EXIT_CODES.failed_fatal, error: { ...error, retryable: false } });
    process.exit(EXIT_CODES.failed_fatal);
    break;
  }

  case "flaky":
    if (attempt === 1) {
      writeStatus({ state: "failed", exitCode: EXIT_CODES.failed_retryable, error: { code: "SANDBOX_START_FAILED", message: "一時的な失敗", retryable: true } });
      process.exit(EXIT_CODES.failed_retryable);
    }
    finishOk();
    break;

  case "crash": // 1 回目は最終状態を書かずに落ちる（再試行可否は不明）
    if (attempt === 1) process.exit(1);
    finishOk();
    break;

  case "loop_crash": // 1 回目は 3 周目で、2 回目は最初の status を書いた直後に落ちる
    if (attempt === 1) writeStatus({ state: "running", exitCode: null, phase: "review", loop: { current: 3, max: req.maxLoops } });
    if (attempt <= 2) process.exit(1);
    finishOk();
    break;

  case "fatal": // 再試行しない失敗
    writeStatus({ state: "failed", exitCode: EXIT_CODES.failed_fatal, error: { code: "BAD_CONFIG", message: "設定が不正", retryable: false } });
    process.exit(EXIT_CODES.failed_fatal);
    break;

  case "fatal10": // 契約違反: 終了コードは 10 だが、status は再試行不可
    writeStatus({ state: "failed", exitCode: EXIT_CODES.failed_retryable, error: { code: "BAD_CONFIG", message: "設定が不正", retryable: false } });
    process.exit(EXIT_CODES.failed_retryable);
    break;

  case "loop":
    writeStatus({
      state: "loop_exceeded",
      exitCode: EXIT_CODES.loop_exceeded,
      phase: "review",
      loop: { current: req.maxLoops, max: req.maxLoops },
      lastReview: { verdict: "changes_requested", openFindings: 2, summary: "指摘が解消しない" },
    });
    process.exit(EXIT_CODES.loop_exceeded);
    break;

  case "cancelled":
    writeStatus({ state: "cancelled", exitCode: EXIT_CODES.cancelled });
    process.exit(EXIT_CODES.cancelled);
    break;

  case "blocked_empty": // 契約違反: blockers が空
    writeStatus({ state: "blocked", exitCode: EXIT_CODES.blocked });
    process.exit(EXIT_CODES.blocked);
    break;

  case "loop_blocked": // 3 周目で不明点が見つかる
  case "blocked":
    if (req.resolutions.length === 0) finishBlocked();
    finishOk();
    break;

  case "blocked_gate": // blocked と同じく質問し、回答の後は gate と同じ
    if (req.resolutions.length === 0) finishBlocked();
    finishOnRelease();
    break;

  case "gate": // out/release ができるまで実行中のままにする（実行中の状態を外から確かめるため）
    finishOnRelease();
    break;

  default:
    finishOk();
}

function commitPartial(): void {
  writeFileSync(join(req.workdir, "partial.txt"), "途中\n");
  git("add", "partial.txt");
  git("commit", "-m", "test: 途中までの作業");
}

function finishOnRelease(): void {
  setInterval(() => {
    if (existsSync(join(out, "release"))) finishOk();
  }, 50);
  setTimeout(() => process.exit(1), 60_000); // 取り残し防止
}

function finishBlocked(): never {
  emit({ type: "blocked", blockerIds: ["b1"] });
  writeStatus({
    state: "blocked",
    exitCode: EXIT_CODES.blocked,
    phase: "spec_analysis",
    ...(scenario === "loop_blocked" ? { loop: { current: 3, max: req.maxLoops } } : {}),
    blockers: [
      {
        id: "b1",
        kind: "spec_ambiguity",
        question: "ページサイズの上限と既定値が指示書に無い。",
        evidence: "指示書に数値の記載なし",
        impact: "境界値テストが書けない",
        options: [{ label: "最大100/既定20", description: "既存APIと揃える" }],
      },
    ],
  });
  process.exit(EXIT_CODES.blocked);
}

function finishOk(): never {
  // 解消内容が仕様に反映されていること（= 承認済みコミットから作業していること）を検証する
  for (const r of req.resolutions) {
    const spec = readFileSync(join(req.workdir, req.specPath), "utf8");
    if (!spec.includes(r.answer)) {
      writeStatus({ state: "failed", exitCode: EXIT_CODES.failed_fatal, error: { code: "SPEC_NOT_APPLIED", message: "解消内容が仕様に無い", retryable: false } });
      process.exit(EXIT_CODES.failed_fatal);
    }
  }
  mkdirSync(join(req.workdir, "impl"), { recursive: true });
  writeFileSync(join(req.workdir, "impl", `${req.issue.id}.txt`), `implemented issue ${req.issue.id} (attempt ${attempt})\n`);
  git("add", "impl");
  git("commit", "--allow-empty", "-m", `feat: implement issue ${req.issue.id}`);
  git("push", "origin", req.git.branch);
  const sha = git("rev-parse", "HEAD");
  emit({ type: "pushed", branch: req.git.branch, sha });
  // no_pr は PR の番号を取得できなかった想定。other_pr は、PR の番号が issue の番号と違う想定
  const number = Number(req.issue.id) + (scenario === "other_pr" ? 1000 : 0);
  const pr = scenario === "no_pr" ? null : { url: `https://example.test/pull/${number}`, number };
  if (pr) emit({ type: "pr_created", ...pr });
  writeStatus({
    state: "succeeded",
    exitCode: EXIT_CODES.succeeded,
    phase: "finalize",
    pushedSha: sha,
    pr,
    lastReview: { verdict: "approve", openFindings: 0, summary: "指摘事項なし" },
  });
  emit({ type: "run_finished", state: "succeeded", exitCode: 0 });
  process.exit(0);
}
