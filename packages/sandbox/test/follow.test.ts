import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { writeStatusAtomic, type Status } from "@snpa/common";
import { fitWidth } from "../src/follow.js";
import { assertColor, BIN, blocks, COLOR_CODE, CONTROL, killAll, noPty, plain, sleep, start, symbolOf, type Block, type Color } from "./follow-display.js";

const SECRET = "dummy-secret-value-0123456789";
const env = { GITHUB_TOKEN: SECRET };
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const MINUTE = 60_000;

const started = { type: "run_started", stack: "node", maxLoops: 3 };
const log = (message: string, level = "info") => ({ type: "log", level, message });
const phaseStarted = (phase: string, loop = 1) => ({ type: "phase_started", phase, loop });
const phaseFinished = (phase: string, ok = true, loop = 1) => ({ type: "phase_finished", phase, loop, ok, durationMs: 445_000 });
const testsRan = (ok: boolean, over: object = {}) => ({ type: "tests_ran", loop: 1, ok, ...over });
const review = (verdict: "approve" | "changes_requested") => ({ type: "review_result", loop: 1, verdict, openFindings: verdict === "approve" ? 0 : 2, summary: "要約" });
const question = { id: "limit", kind: "other" as const, question: "上限はいくつですか", evidence: "", impact: "", options: [] };
const finished = (state: Status["state"], exitCode: number): Partial<Status> => ({ state, exitCode, finishedAt: ago(0) });

/** runs/issue-1 の形のディレクトリと、sandbox の代わりに記録を書く手段 */
function makeRun(events: object[] = [], over: Partial<Status> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "follow-"));
  const out = join(dir, "out");
  mkdirSync(out);
  const path = join(out, "events.jsonl");
  let seq = 0;
  const line = (e: object) => `${JSON.stringify({ schemaVersion: 1, runId: "issue-1", seq: seq++, ts: ago(0), ...e })}\n`;
  const append = (...more: object[]) => appendFileSync(path, more.map(line).join(""));
  let current: Status = {
    schemaVersion: 1, runId: "issue-1", state: "running", phase: "prod_impl", loop: { current: 1, max: 3 }, branch: "ai/issue-1",
    headSha: null, pushedSha: null, pr: null, blockers: [], lastReview: null, startedAt: ago(60 * MINUTE), updatedAt: ago(0),
    finishedAt: null, heartbeatAt: ago(0), exitCode: null, error: null, artifacts: { eventsLog: "events.jsonl" },
  };
  const status = (patch: Partial<Status> = {}) => {
    current = writeStatusAtomic(out, { ...current, heartbeatAt: ago(0), ...patch });
  };
  status(over);
  if (events.length > 0) append(...events);
  return { dir, out, path, line, append, status };
}

const follow = (dir: string, opts: Parameters<typeof start>[1] = {}) => start([BIN, "status", "--follow", dir], { ...opts, env: { ...env, ...opts.env } });
const snpa = (...args: string[]) => spawnSync(process.execPath, [BIN, ...args], { encoding: "utf8", env: { ...process.env, ...env }, timeout: 20_000 });
const count = (text: string, part: string) => text.split(part).length - 1;
const has = (part: string) => (out: string) => out.includes(part);

afterEach(killAll);

describe("status --follow: 流し続ける", () => {
  it("直近の起動の出来事を最初から表示し、増えた出来事を、重複も抜けも無く起きた順に表示する", async () => {
    const run = makeRun([started, log("前の起動の記録"), started, log("最初の記録"), log("出さない記録", "debug")]);
    const f = follow(run.dir);
    await f.waitFor(has("最初の記録"), "最初の記録");
    const names = Array.from({ length: 30 }, (_, i) => `記録-${String(i).padStart(2, "0")}。`);
    for (let i = 0; i < names.length; i += 3) {
      run.append(...names.slice(i, i + 3).map((n) => log(n)));
      await sleep(70);
    }
    await f.waitFor(has(names.at(-1)!), "最後の記録", 5_000);
    await sleep(1_500);
    assert.deepEqual(f.out().match(/記録-\d\d。/g), names);
    assert.equal(count(f.out(), "最初の記録"), 1);
    assert.doesNotMatch(f.out(), /前の起動の記録|出さない記録/);
    assert.ok(f.alive());
  });

  it("outputDir を直接指定できる。events.jsonl がまだ無くても待つ", async () => {
    const run = makeRun();
    const f = follow(run.out);
    await sleep(1_500);
    assert.ok(f.alive(), f.out());
    run.append(started, log("始まりました"));
    await f.waitFor(has("始まりました"), "出来事");
  });

  it("書きかけの行は、書き終わってから 1 回だけ表示する。壊れた行があっても続ける", async () => {
    const run = makeRun([started, log("一つ目")]);
    const f = follow(run.dir);
    await f.waitFor(has("一つ目"), "一つ目");
    const bytes = Buffer.from(run.line(log("分けて書いた記録")));
    const middle = bytes.indexOf("分") + 1; // 文字の途中で切る
    appendFileSync(run.path, bytes.subarray(0, middle));
    await sleep(1_500);
    assert.ok(f.alive(), f.out());
    appendFileSync(run.path, bytes.subarray(middle));
    await f.waitFor(has("分けて書いた記録"), "分けて書いた記録");
    appendFileSync(run.path, '{"type":"log",壊れた行\n{"type":"unknown"}\n');
    run.append(log("壊れた行の後"));
    await f.waitFor(has("壊れた行の後"), "壊れた行の後");
    await sleep(700);
    assert.equal(count(f.out(), "分けて書いた記録"), 1);
    assert.doesNotMatch(f.out(), /\uFFFD|壊れた行$/m);
  });

  it("起動し直しの間に status.json が無くなったり壊れたりしても、終わらずに待つ", async () => {
    const run = makeRun([started, log("一つ目")]);
    const f = follow(run.dir);
    await f.waitFor(has("一つ目"), "一つ目");
    rmSync(join(run.out, "status.json"));
    await sleep(1_500);
    assert.ok(f.alive(), f.out());
    writeFileSync(join(run.out, "status.json"), "{");
    await sleep(1_500);
    assert.ok(f.alive(), f.out());
    run.status();
    run.append(started, log("起動し直した後"));
    await f.waitFor(has("起動し直した後"), "起動し直した後");
    assert.equal(count(f.out(), "一つ目"), 1);
  });

  it("止まったら status と同じ内容を表示して待ち、再開したら続きを表示する", async () => {
    const run = makeRun([started, log("分析します")]);
    const f = follow(run.dir);
    await f.waitFor(has("分析します"), "分析します");
    run.append({ type: "blocked", blockerIds: ["limit"] }, { type: "run_finished", state: "blocked", exitCode: 40 });
    run.status({ ...finished("blocked", 40), blockers: [question] });
    const blocked = snpa("status", run.dir).stdout.trimEnd();
    assert.match(blocked, /確認したいこと（1 件）/);
    await f.waitFor(has(blocked), "止まったときの内容");
    await sleep(1_500);
    assert.ok(f.alive(), f.out());
    assert.equal(count(f.out(), "確認したいこと（1 件）"), 1, "何度も出さない");

    run.status({ state: "running", exitCode: null, finishedAt: null, blockers: [] });
    run.append(started, phaseStarted("test_impl"), log("再開しました"));
    await f.waitFor(has("再開しました"), "再開の続き");
    assert.ok(f.out().indexOf("テストの実装", f.out().indexOf(blocked) + blocked.length) > 0);

    run.append({ type: "run_finished", state: "succeeded", exitCode: 0 });
    run.status({ ...finished("succeeded", 0), pr: { url: "https://github.com/o/r/pull/7", number: 7 } });
    const done = snpa("status", run.dir).stdout.trimEnd();
    await f.waitFor(has(done), "完了の内容");
    await sleep(700);
    assert.ok(f.alive());
    assert.deepEqual([count(f.out(), "分析します"), count(f.out(), "再開しました")], [1, 1]);
  });

  it("始めた時点で終わっている run は、出来事と結果を表示して待つ", async () => {
    const run = makeRun([started, log("前の出来事"), { type: "run_finished", state: "cancelled", exitCode: 130 }], finished("cancelled", 130));
    const summary = snpa("status", run.dir).stdout.trimEnd();
    const f = follow(run.dir);
    await f.waitFor(has(summary), "結果");
    assert.ok(f.out().indexOf("前の出来事") < f.out().indexOf(summary));
    await sleep(1_000);
    assert.ok(f.alive());
  });

  for (const [ms, stale] of [[90_000, false], [130_000, true]] as const) {
    it(`heartbeat が ${ms / 1000} 秒前なら、「応答がありません」と${stale ? "出す" : "出さない"}`, async () => {
      const run = makeRun([started, log("一つ目")], { heartbeatAt: ago(ms) });
      run.status({ heartbeatAt: ago(ms) });
      const f = follow(run.dir);
      await f.waitFor(has("一つ目"), "一つ目");
      await sleep(1_500);
      assert.equal(count(f.out(), "応答がありません"), stale ? 1 : 0, f.out());
      assert.ok(f.alive());
    });
  }

  it("追っている間に heartbeat が古くなったら、「応答がありません」と 1 回だけ出す", async () => {
    const run = makeRun([started, log("一つ目")]);
    const f = follow(run.dir);
    await f.waitFor(has("一つ目"), "一つ目");
    run.status({ heartbeatAt: ago(3 * MINUTE) });
    await f.waitFor(has("応答がありません"), "応答がありません", 5_000);
    await sleep(2_000);
    assert.equal(count(f.out(), "応答がありません"), 1);
  });

  it("端末でなければ、制御文字も色もスピナーの行も出さない", async () => {
    const run = makeRun([started, phaseStarted("prod_impl"), log("\x1b[31m赤い\x1b]0;題\x07文\r上書き")]);
    const f = follow(run.dir);
    await f.waitFor(has("上書き"), "記録");
    run.append(testsRan(false, { command: "pnpm test", exitCode: 1 }), log("終わり"));
    await f.waitFor(has("終わり"), "終わり");
    await sleep(1_500);
    assert.doesNotMatch(f.out(), CONTROL);
    assert.doesNotMatch(f.out(), /経過/);
  });

  it("Ctrl+C（SIGINT）で、終了コード 0 で終わる。run のファイルは読むだけ", async () => {
    const run = makeRun([started, log("一つ目")]);
    const snapshot = () => readdirSync(run.out).sort().map((n) => [n, readFileSync(join(run.out, n), "utf8"), statSync(join(run.out, n)).mtimeMs]);
    const before = [readdirSync(run.dir), snapshot()];
    const f = follow(run.dir);
    await f.waitFor(has("一つ目"), "一つ目");
    await sleep(1_200);
    assert.deepEqual(await f.interrupt(), { code: 0, signal: null }, f.out());
    assert.deepEqual([readdirSync(run.dir), snapshot()], before);
  });

  it("始めたときに status.json が無いか壊れていれば、status と同じ理由を出して 30", () => {
    const missing = mkdtempSync(join(tmpdir(), "follow-"));
    const broken = makeRun();
    writeFileSync(join(broken.out, "status.json"), "{");
    const invalid = makeRun();
    writeFileSync(join(invalid.out, "status.json"), '{"schemaVersion":1}');
    for (const dir of [missing, join(missing, "none"), broken.dir, invalid.dir]) {
      const expected = snpa("status", dir);
      const r = snpa("status", "--follow", dir);
      assert.deepEqual([r.status, r.stdout, r.stderr], [30, "", expected.stderr], dir);
    }
  });

  it("使い方の誤りは 30。--follow は status だけで使える", () => {
    const run = makeRun();
    for (const args of [["status", "--follow"], ["status", "--follow", run.dir, "extra"], ["status", "--follow", run.dir, "--stack", "x"], ["stacks", "list", "--follow"], ["doctor", "--follow"]]) {
      const r = snpa(...args);
      assert.equal(r.status, 30, args.join(" "));
      assert.match(r.stderr, /usage/, args.join(" "));
      assert.doesNotMatch(r.stderr, /Unknown option/, args.join(" "));
    }
  });
});

/** 表の種類ごとに 1 件以上。前後に目印の記録を挟み、表示の位置から出来事を特定する */
const KINDS: { name: string; event: object; kind: Kind; contains?: RegExp; cliLog?: boolean }[] = [
  { name: "始める前のテストの失敗", event: testsRan(false, { loop: 0, command: "pnpm test", exitCode: 1 }), kind: "failure", contains: /テスト: 失敗[^]*終了コード 1[^]*/, cliLog: true },
  { name: "フェーズの開始", event: phaseStarted("test_impl"), kind: "start", contains: /テストの実装/ },
  { name: "テストを書いた直後のテストの失敗", event: testsRan(false, { command: "pnpm test", exitCode: 1 }), kind: "expected", contains: /テスト: 失敗[^]*想定どおり/, cliLog: false },
  { name: "フェーズの完了", event: phaseFinished("test_impl"), kind: "success", contains: /テストの実装[^]*7 分 25 秒/ },
  { name: "実装の開始", event: phaseStarted("prod_impl"), kind: "start", contains: /実装/ },
  { name: "実装中のテストの失敗", event: testsRan(false, { command: "pnpm test", exitCode: 2 }), kind: "failure", contains: /テスト: 失敗[^]*終了コード 2/, cliLog: true },
  { name: "テストの成功", event: testsRan(true, { command: "pnpm test", exitCode: 0 }), kind: "success", contains: /テスト: 成功/ },
  { name: "レビューの承認", event: review("approve"), kind: "success", contains: /承認/ },
  { name: "push", event: { type: "pushed", branch: "ai/issue-1", sha: "0123456789" }, kind: "success", contains: /ai\/issue-1/ },
  { name: "PR の作成", event: { type: "pr_created", url: "https://github.com/o/r/pull/7", number: 7 }, kind: "success", contains: /pull\/7/ },
  { name: "レビューの必ず直す指摘", event: review("changes_requested"), kind: "warning", contains: /必ず直す指摘が 2 件/ },
  { name: "警告", event: log("気になる点", "warn"), kind: "warning", contains: /気になる点/ },
  { name: "エラーのログ", event: log("書けません", "error"), kind: "failure", contains: /書けません/ },
  { name: "フェーズの失敗", event: phaseFinished("prod_impl", false), kind: "failure", contains: /失敗/ },
  { name: "エラー", event: { type: "error", error: { code: "SERVICE_FAILED", message: "DB が止まりました", retryable: true } }, kind: "failure", contains: /DB が止まりました/ },
  { name: "質問で停止", event: { type: "blocked", blockerIds: ["limit"] }, kind: "question" },
  { name: "通常のログ（文の中身で種類を変えない）", event: log("Claude: テストの失敗、警告、エラー、承認"), kind: "plain", contains: /Claude:/ },
];
type Kind = "start" | "success" | "failure" | "expected" | "warning" | "question" | "plain";
const COLORS: Record<Kind, Exclude<Color, "other">> = { start: "blue", success: "green", failure: "red", expected: "gray", warning: "yellow", question: "yellow", plain: "gray" };

const mark = (i: number) => log(`<<目印${i}>>`);
const kindEvents = () => [started, mark(0), ...KINDS.flatMap((k, i) => [k.event, mark(i + 1)])];

/** 目印の間の表示を、出来事ごとに取り出す */
async function showKinds(opts: Parameters<typeof start>[1] = {}) {
  const run = makeRun(kindEvents(), finished("failed", 10));
  const f = follow(run.dir, opts);
  await f.waitFor(has(`<<目印${KINDS.length}>>`), "最後の目印");
  await sleep(300);
  const all = blocks(f.out());
  const at = (i: number) => all.findIndex((b) => b.text.includes(`<<目印${i}>>`));
  const shown = KINDS.map((k, i): Block => {
    const between = all.slice(at(i) + 1, at(i + 1));
    assert.equal(between.length, 1, `${k.name}は 1 件で表示する:\n${between.map((b) => b.text).join("\n")}`);
    return between[0]!;
  });
  return { run, out: f.out(), shown };
}

describe("status --follow: 出来事の表示", () => {
  it("種類ごとに決めた絵文字と文を出し、通常のログには記号を付けない", async () => {
    const { run, shown } = await showKinds();
    const symbols = new Map<Kind, Set<string>>();
    KINDS.forEach((k, i) => {
      const block = shown[i]!;
      if (k.contains) assert.match(block.text, k.contains, k.name);
      const symbol = symbolOf(block);
      if (k.kind === "plain") return assert.equal(symbol, null, block.text);
      assert.ok(symbol, `${k.name}に記号がありません: ${block.text}`);
      symbols.set(k.kind, (symbols.get(k.kind) ?? new Set()).add(symbol));
      const path = join(run.out, "cli.log");
      if (k.cliLog !== undefined) assert.equal(block.text.includes(path), k.cliLog, `${k.name}の cli.log: ${block.text}`);
    });
    // 記号だけで種類が分かるよう、違う種類で同じ記号を使わない
    const kinds = [...symbols];
    for (const [i, [a, x]] of kinds.entries()) {
      for (const [b, y] of kinds.slice(i + 1)) assert.deepEqual([...x].filter((s) => y.has(s)), [], `${a} と ${b} が同じ記号です`);
    }
  });

  it("端末では、種類ごとに決めた色を付ける", { skip: noPty }, async () => {
    const { shown } = await showKinds({ tty: true });
    KINDS.forEach((k, i) => assertColor(shown[i]!, COLORS[k.kind]));
  });

  it("端末でも NO_COLOR があれば色を付けない。記号と文は同じ", { skip: noPty }, async () => {
    const { out, shown } = await showKinds({ tty: true, env: { NO_COLOR: "1" } });
    assert.doesNotMatch(out, COLOR_CODE);
    assert.ok(symbolOf(shown[0]!), shown[0]!.text);
  });

  it("テストの結果は、コマンドと失敗の理由を出す。項目の無い古い記録は、成否だけ", async () => {
    const run = makeRun([
      started, phaseStarted("prod_impl"),
      testsRan(true, { command: "pnpm test:ok", exitCode: 0 }),
      testsRan(false, { command: "pnpm test:ng", exitCode: 3 }),
      testsRan(false, { command: "pnpm test:slow", timedOut: true }),
      testsRan(false), testsRan(true), log("終わり"),
    ]);
    const f = follow(run.dir);
    await f.waitFor(has("終わり"), "終わり");
    const [, ok, ng, slow, oldNg, oldOk] = blocks(f.out()).map((b) => b.text);
    assert.match(ok!, /テスト: 成功[^]*pnpm test:ok/);
    assert.match(ng!, /テスト: 失敗[^]*終了コード 3[^]*pnpm test:ng|テスト: 失敗[^]*pnpm test:ng[^]*終了コード 3/);
    assert.match(slow!, /テスト: 失敗[^]*(時間切れ|打ち切り)/);
    assert.match(slow!, /pnpm test:slow/);
    assert.doesNotMatch(slow!, /終了コード/);
    assert.match(oldNg!, /テスト: 失敗/);
    assert.match(oldOk!, /テスト: 成功/);
    assert.doesNotMatch(`${oldNg}\n${oldOk}`, /終了コード|時間切れ|打ち切り|undefined|null/);
  });

  it("AI の書いた文とコマンドは、制御文字を除き、秘密情報を伏せる。端末でも、書かれた色は出ない", { skip: noPty }, async () => {
    const evil = `\x1b[35m紫\x1b]0;題名\x07\x1b[2J\u202e ${SECRET}`;
    const run = makeRun([started, log(`記録 ${evil}`), testsRan(false, { command: `sh ${evil}`, exitCode: 1 }), log("終わり")]);
    const f = follow(run.dir, { tty: true });
    await f.waitFor(has("終わり"), "終わり");
    assert.ok(!f.out().includes(SECRET), f.out());
    assert.doesNotMatch(f.out(), /\x1b\[35m|\x1b\]0;|\x1b\[2J|\u202e/);
    const [first, second] = blocks(f.out());
    assert.match(first!.text, /記録 紫.* \*\*\*/);
    assert.match(second!.text, /sh 紫.* \*\*\*/);
  });
});

describe("status --follow: スピナーの行の幅", () => {
  it("端末の幅より 1 桁以上短くなるように切る。全角は 2 桁と数える", () => {
    assert.equal(fitWidth("abcdef", 6), "abcde");
    assert.equal(fitWidth("ab実装中", 8), "ab実装");
    assert.equal(fitWidth("ab実装中", 7), "ab実装");
    assert.equal(fitWidth("ab実装中", 6), "ab実");
  });

  it("収まる行と、幅が分からないときは、そのまま出す", () => {
    assert.equal(fitWidth("ab実装中", 9), "ab実装中");
    assert.equal(fitWidth("ab実装中", undefined), "ab実装中");
    assert.equal(fitWidth("ab実装中", 0), "ab実装中");
  });
});

describe("status --follow: 端末", { skip: noPty }, () => {
  /** 画面に出たスピナーの行。[スピナー, 経過時間] */
  const frames = (out: string) => [...plain(out).matchAll(/(\S+)[ \t]*実装中（ループ 1\/3、([^）\n]*)経過）/g)].map((m) => [m[1]!, m[2]!] as const);

  it("記録が増えない間も、スピナーが動き、今のフェーズの経過時間が進む", async () => {
    const run = makeRun([started, { ...phaseStarted("prod_impl"), ts: ago(10 * MINUTE) }]);
    const f = follow(run.dir, { tty: true });
    await f.waitFor((o) => new Set(frames(o).map(([, time]) => time)).size >= 3, "経過時間の進み");
    assert.ok(new Set(frames(f.out()).map(([spinner]) => spinner)).size >= 2, "スピナーが動く");
    assert.match(frames(f.out())[0]![1], /^10 分/);
    // 出来事は、スピナーの行と混ざらずに表示し、その後もスピナーは下に出る
    run.append(log("途中の記録"));
    await f.waitFor(has("途中の記録"), "途中の記録");
    const after = f.out().indexOf("途中の記録");
    await f.waitFor((o) => frames(o.slice(after)).length > 0, "記録の後のスピナー");
    assert.equal(count(f.out(), "途中の記録"), 1);
    assert.equal(blocks(f.out()).filter((b) => b.text.includes("途中の記録")).length, 1);
    // 改行して積まずに、同じ行を書き換える
    assert.ok(f.out().split("\n").filter((l) => l.includes("実装中")).length <= 3, f.out());
  });

  it("幅の狭い端末でも、スピナーの行が折り返さない", async () => {
    const run = makeRun([started, { ...phaseStarted("finalize"), ts: ago(10 * MINUTE) }], { phase: "finalize" });
    const f = follow(run.dir, { tty: true, cols: 40 });
    const rows = (out: string) => plain(out).split("\n").filter((l) => l.includes("push と PR の作成中"));
    // 最後の行は、書いている途中のことがある
    await f.waitFor((o) => rows(o).filter((l) => l.includes("ループ 1/3")).length >= 5, "スピナー");
    for (const row of rows(f.out())) {
      const width = [...row].reduce((n, c) => n + (/[\u3000-\u9fff\uff00-\uff60]/.test(c) ? 2 : 1), 0);
      assert.ok(width < 40, `${width} 桁: ${row}`);
    }
  });

  it("run が終わったら、スピナーを止める。再開したら、また出す", async () => {
    const run = makeRun([started, phaseStarted("prod_impl")]);
    const f = follow(run.dir, { tty: true });
    await f.waitFor((o) => frames(o).length > 0, "スピナー");
    run.status(finished("succeeded", 0));
    await f.waitFor(has("完了しました"), "結果");
    await sleep(500);
    const length = f.out().length;
    await sleep(1_500);
    assert.equal(frames(f.out().slice(length)).length, 0);
    run.status({ state: "running", exitCode: null, finishedAt: null });
    run.append(started, phaseStarted("prod_impl"));
    await f.waitFor((o) => frames(o.slice(length)).length > 0, "再開後のスピナー");
  });

  it("応答が無ければ、スピナーを止めて「応答がありません」と出す", async () => {
    const run = makeRun([started, phaseStarted("prod_impl")]);
    const f = follow(run.dir, { tty: true });
    await f.waitFor((o) => frames(o).length > 0, "スピナー");
    run.status({ heartbeatAt: ago(3 * MINUTE) });
    await f.waitFor(has("応答がありません"), "応答がありません", 5_000);
    await sleep(500);
    const length = f.out().length;
    await sleep(1_500);
    assert.ok(new Set(frames(f.out().slice(length)).map(([spinner]) => spinner)).size <= 1, "スピナーは動かない");
  });

  for (const [name, over] of [["実行中", {}], ["終了後", finished("succeeded", 0)]] as const) {
    it(`Ctrl+C（${name}）で、終了コード 0 で終わり、カーソルと色が元に戻る`, async () => {
      const run = makeRun([started, phaseStarted("prod_impl")], over);
      const status = readFileSync(join(run.out, "status.json"), "utf8");
      const f = follow(run.dir, { tty: true });
      await f.waitFor(has(name === "実行中" ? "経過" : "完了しました"), "表示");
      const { code } = await f.interrupt();
      assert.equal(code, 0, f.out());
      const cursor = f.out().match(/\x1b\[\?25[lh]/g);
      if (cursor) assert.equal(cursor.at(-1), "\x1b[?25h");
      const color = [...f.out().matchAll(/\x1b\[([0-9;]*)m/g)].at(-1)?.[1];
      if (color !== undefined) assert.match(color, /^(0?|39|22)$/);
      assert.equal(readFileSync(join(run.out, "status.json"), "utf8"), status);
    });
  }

  it("--follow の無い status は、端末でも今までどおり", async () => {
    const run = makeRun([], finished("succeeded", 0));
    const f = start([BIN, "status", run.dir], { tty: true, env });
    assert.equal((await f.exited).code, 0);
    assert.equal(f.out().replaceAll("\r\n", "\n"), snpa("status", run.dir).stdout);
  });
});
