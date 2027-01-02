import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { BIN, killAll, noPty, sleep, start } from "./follow-display.js";
import { ago, close, ended, linesOf, MINUTE, prOf, putEvents, putStatus, putStop, question, screen, snapshot, tmp, write } from "./list-helpers.js";

const SECRET = "dummy-secret-value-0123456789";
const env = { GITHUB_TOKEN: SECRET };
const snpa = (...args: string[]) => spawnSync(process.execPath, [BIN, ...args], { encoding: "utf8", env: { ...process.env, ...env }, timeout: 20_000 });

/** 一覧を出して 0 で終わることを確かめて、出力を返す */
function list(...dirs: string[]): string {
  const r = snpa("status", ...dirs);
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

/** 理由を示して 30 で終わり、一覧は出さないことを確かめて、理由を返す */
function refused(...args: string[]): string {
  const r = snpa(...args);
  assert.equal(r.status, 30, `${args.join(" ")}\n${r.stdout}${r.stderr}`);
  assert.equal(r.stdout, "", args.join(" "));
  assert.notEqual(r.stderr.trim(), "");
  return r.stderr;
}

/** name の行がちょうど 1 行あることを確かめて、返す */
function row(out: string, name: string): string {
  const lines = linesOf(out, name);
  assert.equal(lines.length, 1, `${name} の行は 1 行:\n${out}`);
  return lines[0]!;
}

const absent = (out: string, name: string) => assert.ok(!out.includes(name), `${name} は出さない:\n${out}`);

/** 名前の行が、この順に並ぶ */
function ordered(out: string, names: string[]) {
  const all = out.split("\n");
  const at = names.map((n) => all.indexOf(row(out, n)));
  assert.deepEqual(at, [...at].sort((a, b) => a - b), `この順に並びません: ${names.join(" → ")}\n${out}`);
}

afterEach(killAll);

describe("status: run の一覧（run の探し方）", () => {
  it("<runId> と <owner>/<repo>/<runId> の両方の run を見つけ、<dir> からの相対パスで出す", () => {
    const root = tmp();
    putStatus(join(root, "issue-12"));
    putStatus(join(root, "your-org", "your-repo", "issue-7"));
    putStop(join(root, "your-org", "your-repo", "stopped-only"));
    const out = list(root);
    row(out, "issue-12");
    row(out, "your-org/your-repo/issue-7");
    row(out, "your-org/your-repo/stopped-only");
    assert.match(out, /実行中 2/);
    assert.match(out, /回答待ち 1/);
  });

  it("run の中（work/ の clone など）、.trash などの隠しディレクトリ、シンボリックリンクは探さない", () => {
    const root = tmp();
    const outside = tmp();
    putStatus(join(root, "issue-1"));
    putStatus(join(root, "issue-1", "work", "ghost-in-work"));
    putStop(join(root, "issue-2"));
    putStatus(join(root, "issue-2", "work", "ghost-under-stops"));
    putStatus(join(root, "your-org", "your-repo", "issue-3"));
    putStatus(join(root, "your-org", "your-repo", "issue-3", "work", "ghost-deep"));
    putStatus(join(root, ".trash", "ghost-trash"));
    putStatus(join(root, "your-org", ".hidden", "ghost-hidden"));
    putStatus(join(outside, "ghost-linked"));
    symlinkSync(join(outside, "ghost-linked"), join(root, "link-to-run"));
    symlinkSync(outside, join(root, "link-to-root"));
    symlinkSync(root, join(root, "your-org", "loop"));
    const out = list(root);
    for (const name of ["issue-1", "issue-2", "your-org/your-repo/issue-3"]) row(out, name);
    for (const name of ["ghost", "link-to", "loop"]) absent(out, name);
    assert.match(out, /実行中 2/);
  });

  it("準備中の run（clone しただけ、依頼や以前の状態だけがある）も出し、clone の中は探さない", () => {
    const root = tmp();
    mkdirSync(join(root, "cloned", "work", ".git"), { recursive: true });
    mkdirSync(join(root, "your-org", "your-repo", "cloning", "work.tmp", ".git"), { recursive: true });
    mkdirSync(join(root, "starting", "work.tmp-0a1b2c3d", ".git"), { recursive: true });
    write(join(root, "requested", "out", "request.json"), "{}");
    write(join(root, "retired", "out", "status.prev.json"), "{}");
    write(join(root, "stated", "state.json"), "{}");
    for (const run of ["cloned", "requested", "retired", "stated"]) {
      putStatus(join(root, run, "work", "ghost-status"));
      putStop(join(root, run, "work", "ghost-stops"));
    }
    const out = list(root);
    for (const name of ["cloned", "starting", "your-org/your-repo/cloning", "requested", "retired", "stated"]) assert.match(row(out, name), /準備中/);
    assert.match(out, /準備中 6/);
    absent(out, "ghost");
    assert.doesNotMatch(out, /記録を読めません|回答待ち|実行中/);
  });

  it("準備中の run だけでも、一覧を出す", () => {
    const root = tmp();
    write(join(root, "issue-12", "out", "request.json"), "{}");
    row(list(root), "issue-12");
  });

  for (const repo of ["stops", "work", "out", "state.json"]) {
    it(`リポジトリの名前が ${repo} でも、その下の run を出す`, () => {
      const root = tmp();
      putStatus(join(root, "your-org", repo, "issue-1"));
      putStatus(join(root, "your-org", "other", "issue-2"));
      const out = list(root);
      row(out, `your-org/${repo}/issue-1`);
      row(out, "your-org/other/issue-2");
    });
  }

  it("<dir> がシンボリックリンクなら、指す先の run を一覧にする", () => {
    const root = tmp();
    putStatus(join(root, "issue-1"));
    putStatus(join(root, "issue-2"));
    const link = join(tmp(), "runs");
    symlinkSync(root, link);
    const out = list(link);
    row(out, "issue-1");
    row(out, "issue-2");
  });

  it("run のファイルは読むだけで、何も書かない", () => {
    const root = tmp();
    putStatus(join(root, "issue-1"));
    putStop(join(root, "issue-2"));
    write(join(root, "issue-3", "out", "status.json"), "{");
    const before = snapshot(root);
    list(root);
    assert.deepEqual(snapshot(root), before);
  });
});

describe("status: run の一覧（区分と並び）", () => {
  it("区分ごとの順に並べ、区分ごとの件数を出す", () => {
    const root = tmp();
    // 名前の順と、並びの順が一致しないようにする
    close(join(root, "a-aborted"), (() => { putStatus(join(root, "a-aborted"), ended("blocked")); return putStop(join(root, "a-aborted")); })(), "aborted");
    putStatus(join(root, "b-succeeded"), { ...ended("succeeded"), pr: prOf(41) });
    putStatus(join(root, "c-resume"), ended("blocked"));
    close(join(root, "c-resume"), putStop(join(root, "c-resume")), "resumed");
    putStatus(join(root, "d-running"));
    putStatus(join(root, "e-silent"), { heartbeatAt: ago(3 * MINUTE) });
    write(join(root, "f-broken", "out", "status.json"), "{");
    putStatus(join(root, "g-waiting"), ended("blocked"));
    putStop(join(root, "g-waiting"));
    const out = list(root);
    ordered(out, ["g-waiting", "f-broken", "e-silent", "d-running", "c-resume", "b-succeeded", "a-aborted"]);
    assert.match(row(out, "f-broken"), /記録を読めません/);
    for (const count of [/回答待ち 1/, /実行中 1/, /完了 1/, /応答(なし|がありません)/, /再開待ち/, /終了/]) assert.match(out, count);
  });

  it("回答待ち: 停止の種類と、止まってからの時間を出す", () => {
    const root = tmp();
    putStop(join(root, "asked"));
    putStop(join(root, "looped"), { kind: "loop_exceeded" });
    putStop(join(root, "broke"), { kind: "failed", error: { code: "PUSH_REJECTED", message: "エラーの本文", retryable: false } });
    const out = list(root);
    assert.match(row(out, "asked"), /質問 2 件.*12 分( \d+ 秒)?前に停止/);
    assert.match(row(out, "looped"), /ループの上限.*12 分( \d+ 秒)?前に停止/);
    assert.match(row(out, "broke"), /失敗.*12 分( \d+ 秒)?前に停止/);
    assert.match(out, /回答待ち 3/);
  });

  it("stops/ が無い run は、status.json が blocked・loop_exceeded・failed・cancelled なら回答待ち", () => {
    const root = tmp();
    putStatus(join(root, "s-blocked"), { ...ended("blocked"), blockers: [question("q1")] });
    putStatus(join(root, "s-loop"), ended("loop_exceeded"));
    putStatus(join(root, "s-failed"), ended("failed"));
    putStatus(join(root, "s-cancelled"), ended("cancelled"));
    const out = list(root);
    assert.match(out, /回答待ち 4/);
    assert.match(row(out, "s-blocked"), /質問 1 件/);
    assert.match(row(out, "s-loop"), /ループの上限/);
    assert.match(row(out, "s-failed"), /失敗/);
    row(out, "s-cancelled");
  });

  it("最後の停止が未解決なら、status.json の内容によらず回答待ち。前の停止が未解決でも、最後が解決済みなら回答待ちにしない", () => {
    const root = tmp();
    putStatus(join(root, "unresolved-done"), ended("succeeded"));
    putStop(join(root, "unresolved-done"));
    putStatus(join(root, "unresolved-second"), ended("blocked"));
    close(join(root, "unresolved-second"), putStop(join(root, "unresolved-second")), "resumed");
    putStop(join(root, "unresolved-second"), { kind: "loop_exceeded" });
    putStatus(join(root, "last-resolved"), ended("blocked"));
    putStop(join(root, "last-resolved"));
    close(join(root, "last-resolved"), putStop(join(root, "last-resolved")), "resumed");
    const out = list(root);
    assert.match(out, /回答待ち 2/);
    assert.match(row(out, "unresolved-second"), /ループの上限/);
    ordered(out, ["unresolved-done", "last-resolved"]);
    ordered(out, ["unresolved-second", "last-resolved"]);
  });

  for (const reason of ["resumed", "restarted", "superseded"] as const) {
    it(`最後の停止が ${reason} で解決済み: status.json が止まったときのままか、無ければ再開待ち`, () => {
      const root = tmp();
      putStatus(join(root, "kept"), ended("failed"));
      close(join(root, "kept"), putStop(join(root, "kept"), { kind: "failed" }), reason);
      close(join(root, "nostatus"), putStop(join(root, "nostatus")), reason);
      putStatus(join(root, "again"));
      close(join(root, "again"), putStop(join(root, "again")), reason);
      putStatus(join(root, "zz-done"), ended("succeeded"));
      close(join(root, "zz-done"), putStop(join(root, "zz-done")), reason);
      const out = list(root);
      assert.match(out, /再開待ち 2/);
      assert.match(out, /実行中 1/);
      assert.match(out, /完了 1/);
      assert.doesNotMatch(out, /回答待ち [1-9]|記録を読めません/);
      for (const name of ["kept", "nostatus"]) {
        ordered(out, ["again", name]);
        ordered(out, [name, "zz-done"]);
      }
    });
  }

  for (const reason of ["aborted", "issue_closed"] as const) {
    it(`最後の停止が ${reason} で解決済みなら、終了`, () => {
      const root = tmp();
      putStatus(join(root, "closed-one"), ended("blocked"));
      close(join(root, "closed-one"), putStop(join(root, "closed-one")), reason);
      const out = list(root);
      assert.match(out, /終了 1/);
      assert.doesNotMatch(out, /回答待ち [1-9]|再開待ち [1-9]/);
      row(out, "closed-one");
    });
  }

  it("強制終了で status.json が running のまま残っても、その後に停止が解決済みなら、解決の理由で決める", () => {
    const root = tmp();
    const killed = { heartbeatAt: ago(30 * MINUTE) };
    for (const reason of ["aborted", "issue_closed", "resumed"] as const) {
      putStatus(join(root, `k-${reason}`), killed);
      close(join(root, `k-${reason}`), putStop(join(root, `k-${reason}`), { kind: "failed" }), reason);
    }
    const out = list(root);
    assert.match(out, /終了 2/);
    assert.match(out, /再開待ち 1/);
    assert.match(row(out, "k-aborted"), /終了（中止）/);
    assert.match(row(out, "k-resumed"), /再開待ち/);
    assert.doesNotMatch(out, /応答なし|実行中/);
  });

  it("停止が解決した後に動き出した run の heartbeat が古くなれば、応答なし", () => {
    const root = tmp();
    putStatus(join(root, "died-again"), { heartbeatAt: ago(5 * MINUTE) });
    close(join(root, "died-again"), putStop(join(root, "died-again")), "resumed", 10 * MINUTE);
    assert.match(row(list(root), "died-again"), /応答なし/);
  });

  it("heartbeat が 2 分より古い running は応答なし。新しければ実行中", () => {
    const root = tmp();
    putStatus(join(root, "fresh"), { heartbeatAt: ago(90_000) });
    putStatus(join(root, "silent"), { heartbeatAt: ago(130_000) });
    const out = list(root);
    assert.match(out, /実行中 1/);
    assert.match(out, /応答(なし|がありません) ?1?/);
    ordered(out, ["silent", "fresh"]);
  });

  it("実行中は、フェーズ、ループ、今のフェーズの経過時間を出す", () => {
    const root = tmp();
    putStatus(join(root, "impl"));
    putEvents(join(root, "impl"), { type: "run_started", stack: "node", maxLoops: 5 }, { type: "phase_started", phase: "prod_impl", loop: 2, ts: ago(8 * MINUTE) });
    putStatus(join(root, "rev"), { phase: "review", loop: { current: 1, max: 5 } });
    putEvents(join(root, "rev"), { type: "run_started", stack: "node", maxLoops: 5 }, { type: "phase_started", phase: "review", loop: 1, ts: ago(3 * MINUTE) });
    const out = list(root);
    assert.match(row(out, "impl"), /実装（ループ 2\/5）.*8 分( \d+ 秒)?経過/);
    assert.match(row(out, "rev"), /レビュー（ループ 1\/5）.*3 分( \d+ 秒)?経過/);
  });

  it("完了は PR の URL を出す", () => {
    const root = tmp();
    putStatus(join(root, "issue-9"), { ...ended("succeeded"), pr: prOf(41) });
    assert.match(row(list(root), "issue-9"), /完了.*https:\/\/github\.com\/your-org\/your-repo\/pull\/41/);
  });

  it("完了と終了は、合わせて新しい 5 件だけを出し、残りは件数を出す。ほかの区分は省かない", () => {
    const root = tmp();
    // 番号の順と、新しさの順が一致しないようにする
    const age: Record<string, number> = { "done-1": 70, "done-2": 10, "done-3": 60, "done-4": 20, "done-5": 30 };
    for (const [name, minutes] of Object.entries(age)) putStatus(join(root, name), ended("succeeded", minutes * MINUTE));
    for (const [name, minutes] of [["gone-new", 5], ["gone-old", 80]] as const) {
      putStatus(join(root, name), ended("blocked", (minutes + 1) * MINUTE));
      close(join(root, name), putStop(join(root, name), { createdAt: ago((minutes + 1) * MINUTE) }), "aborted", minutes * MINUTE);
    }
    for (let i = 1; i <= 7; i++) putStatus(join(root, `live-${i}`));
    const out = list(root);
    for (const name of ["done-2", "done-4", "done-5", "done-3", "gone-new"]) row(out, name);
    absent(out, "done-1");
    absent(out, "gone-old");
    for (let i = 1; i <= 7; i++) row(out, `live-${i}`);
    assert.match(out, /完了 5/);
    assert.match(out, /終了 2/);
    assert.match(out, /(ほか|他|残り|以外)[^\n]*2 件|2 件[^\n]*(省略|表示していません|ほか)/);
  });
});

describe("status: run の一覧（再試行できる失敗）", () => {
  const error = (retryable: boolean) => ({ code: "SERVICE_FAILED", message: "エラーの本文", retryable });

  it("未解決の停止が無く、failed で再試行できるなら「失敗（再試行できます）」と添える", () => {
    const root = tmp();
    putStatus(join(root, "retry"), { ...ended("failed"), error: error(true) });
    putStatus(join(root, "fatal"), { ...ended("failed"), error: error(false) });
    const out = list(root);
    assert.match(row(out, "retry"), /失敗（再試行できます）/);
    assert.match(row(out, "fatal"), /失敗/);
    assert.doesNotMatch(row(out, "fatal"), /再試行できます/);
    assert.match(out, /回答待ち 2/);
  });

  it("未解決の停止があれば、添えない", () => {
    const root = tmp();
    putStatus(join(root, "stopped"), { ...ended("failed"), error: error(true) });
    putStop(join(root, "stopped"), { kind: "failed", error: error(true) });
    const out = list(root);
    assert.match(row(out, "stopped"), /失敗/);
    assert.doesNotMatch(out, /再試行できます/);
  });
});

describe("status: run の一覧（壊れた記録と、表示する文）", () => {
  for (const [name, broken] of [
    ["status.json が JSON でない", (dir: string) => write(join(dir, "out", "status.json"), "{")],
    ["status.json が契約に合わない", (dir: string) => write(join(dir, "out", "status.json"), '{"schemaVersion":1}')],
    ["停止の記録が壊れている", (dir: string) => { putStatus(dir, ended("blocked")); write(join(dir, "stops", "001.json"), "{"); }],
  ] as const) {
    it(`${name} run は、省かずに「記録を読めません」と出し、ほかの run も表示する`, () => {
      const root = tmp();
      broken(join(root, "bad"));
      putStatus(join(root, "good"));
      putStop(join(root, "waiting"));
      const out = list(root);
      assert.match(row(out, "bad"), /記録を読めません/);
      row(out, "good");
      ordered(out, ["waiting", "bad", "good"]);
    });
  }

  it("質問、停止の理由、エラー、レビューの要約など、AI の書いた文は出さない", () => {
    const root = tmp();
    const review = { verdict: "changes_requested" as const, openFindings: 1, summary: "レビュー要約の本文" };
    putStatus(join(root, "a"), { ...ended("blocked"), blockers: [question("q1")], lastReview: review });
    putStop(join(root, "a"), { lastReview: review });
    putStatus(join(root, "b"), { ...ended("failed"), error: { code: "X", message: "エラーの本文", retryable: true } });
    putStatus(join(root, "c"));
    putEvents(join(root, "c"), { type: "log", level: "warn", message: "警告の本文" });
    assert.doesNotMatch(list(root), /質問の本文|停止理由の本文|エラーの本文|レビュー要約の本文|警告の本文/);
  });

  it("名前と PR の URL の制御文字を除き、秘密情報を伏せる", () => {
    const root = tmp();
    putStatus(join(root, `evil-\x1b[31m赤\u202e-${SECRET}`), { ...ended("succeeded"), pr: { url: `https://github.com/o/r/pull/1?t=${SECRET}`, number: 1 } });
    putStatus(join(root, "plain"));
    const out = list(root);
    assert.doesNotMatch(out, /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202e]/);
    assert.ok(!out.includes(SECRET), out);
    assert.match(out, /evil-赤-\*\*\*/);
  });
});

describe("status: run の一覧（<dir> の指定）", () => {
  it("複数の <dir> は 1 つの一覧にまとめ、どの <dir> の run かが分かる", () => {
    const base = tmp();
    const [alpha, beta] = [join(base, "alpha"), join(base, "beta")];
    putStatus(join(alpha, "issue-1"));
    putStop(join(beta, "issue-1"));
    const out = list(alpha, beta);
    assert.match(out, /alpha/);
    assert.match(out, /beta/);
    assert.equal(out.split("issue-1").length - 1, 2, out);
    assert.equal(out.match(/回答待ち 1/g)?.length, 1, out);
    assert.match(out, /実行中 1/);
  });

  it("一部の <dir> に run が無ければ、一覧を出して、その <dir> は「run がありません」と示す", () => {
    const base = tmp();
    const [full, empty] = [join(base, "full"), join(base, "vacant")];
    putStatus(join(full, "issue-1"));
    mkdirSync(empty);
    const out = list(full, empty);
    assert.match(out, /issue-1/);
    assert.match(out, /run がありません.*vacant|vacant.*run がありません/);
    assert.doesNotMatch(out, /run がありません.*\/full|\/full.*run がありません/);
  });

  it("すべての <dir> に run が無ければ、理由を示して 30", () => {
    const [a, b] = [tmp(), tmp()];
    mkdirSync(join(a, "not-a-run"));
    for (const args of [["status", a], ["status", a, b]]) assert.match(refused(...args), /run[^\n]*(ありません|見つかりません)/);
  });

  it("<dir> が無ければ、ほかに run があっても、その場所を示して 30", () => {
    const root = tmp();
    putStatus(join(root, "issue-1"));
    const none = join(root, "no-such-dir");
    for (const args of [["status", none], ["status", root, none], ["status", none, root]]) assert.ok(refused(...args).includes(none), args.join(" "));
  });

  it("<dir> をたどれなければ、例外で落ちずに、その場所を示して 30", () => {
    const root = tmp();
    const loop = join(root, "loop");
    symlinkSync(loop, loop);
    const reason = refused("status", loop);
    assert.ok(reason.includes(loop), reason);
    assert.doesNotMatch(reason, /\n\s+at /);
  });

  it("一覧を出す場合に、<dir> 自体が run なら、その <dir> を示して 30", () => {
    const root = tmp();
    const other = tmp();
    putStatus(join(other, "issue-9"));
    putStatus(join(root, "issue-1"));
    putStatus(join(root, "issue-2"));
    putStop(join(root, "stops-only"));
    write(join(root, "preparing", "out", "request.json"), "{}");
    for (const [args, run] of [
      [[join(root, "issue-1"), join(root, "issue-2")], join(root, "issue-")],
      [[other, join(root, "issue-2")], join(root, "issue-2")],
      [[other, join(root, "stops-only")], join(root, "stops-only")],
      [[join(root, "stops-only")], join(root, "stops-only")],
      [[join(root, "preparing")], join(root, "preparing")],
    ] as const) {
      const reason = refused("status", ...args);
      assert.ok(reason.includes(run), reason);
      assert.match(reason, /run/);
    }
  });

  it("status.json がある run を 1 つだけ渡せば、今までどおり詳細を出す", () => {
    const root = tmp();
    putStatus(join(root, "issue-1"));
    putStop(join(root, "issue-1"));
    for (const dir of [join(root, "issue-1"), join(root, "issue-1", "out")]) assert.match(list(dir), /^issue-1  実行中です（running）\n  フェーズ/);
  });

  it("<dir> どうしが重なる（同じ、入れ子、リンクの先が同じ）なら、重なった場所を示して 30", () => {
    const root = tmp();
    putStatus(join(root, "issue-1"));
    putStatus(join(root, "owner", "repo", "issue-2"));
    const link = join(tmp(), "linked");
    symlinkSync(root, link);
    for (const dirs of [[root, root], [root, `${root}/`], [root, join(root, "owner")], [join(root, "owner"), root], [root, link]]) {
      const reason = refused("status", ...dirs);
      assert.match(reason, /重な/, dirs.join(" "));
      assert.ok(reason.includes(root), reason);
    }
  });

  it("名前の前方が同じだけの <dir> は、重なりとしない", () => {
    const base = tmp();
    putStatus(join(base, "runs", "issue-1"));
    putStatus(join(base, "runs-old", "issue-2"));
    const out = list(join(base, "runs"), join(base, "runs-old"));
    assert.match(out, /issue-1/);
    assert.match(out, /issue-2/);
  });
});

/* ------------------------------ --follow ------------------------------ */

const follow = (dirs: string[], opts: Parameters<typeof start>[1] = {}) => start([BIN, "status", "--follow", ...dirs], { tty: true, ...opts, env });

/** 今の画面が条件を満たすまで待つ */
async function shows(f: ReturnType<typeof start>, done: (text: string) => boolean, what: string, cols = 160, rows = 50) {
  await f.waitFor((o) => done(screen(o, cols, rows).text), what);
  return screen(f.out(), cols, rows).text;
}

describe("status --follow: 一覧（端末でない、始められない）", () => {
  it("端末でなければ、snpa watch を案内して 30", () => {
    const root = tmp();
    putStatus(join(root, "issue-1"));
    putStatus(join(root, "issue-2"));
    assert.match(refused("status", "--follow", root), /端末[^]*snpa watch/);
  });

  it("run が無い、<dir> が無い、run 自体を渡した、重なる場合は、始めずに 30", { skip: noPty }, async () => {
    const root = tmp();
    putStatus(join(root, "issue-1"));
    const empty = tmp();
    for (const [dirs, reason] of [
      [[empty], /run[^\n]*(ありません|見つかりません)/],
      [[root, join(root, "no-such-dir")], /no-such-dir/],
      [[root, join(root, "issue-1")], /issue-1/],
      [[root, root], /重な/],
    ] as const) {
      const f = follow([...dirs]);
      const { code } = await f.exited;
      assert.equal(code, 30, f.out());
      assert.match(f.out(), reason);
    }
  });
});

describe("status --follow: 一覧", { skip: noPty }, () => {
  it("状態の変化と、新しく始まった run を、同じ画面に反映する。run が無くなっても待つ", async () => {
    const root = tmp();
    const vacant = tmp();
    putStatus(join(root, "issue-1"));
    const f = follow([root, vacant]);
    let now = await shows(f, (t) => t.includes("issue-1") && /実行中 1/.test(t), "最初の一覧");
    assert.match(now, /run がありません/);

    putStatus(join(root, "issue-1"), { ...ended("succeeded"), pr: prOf(41) });
    putStatus(join(vacant, "issue-2"));
    putStatus(join(root, "your-org", "your-repo", "issue-3"));
    now = await shows(f, (t) => /完了 1/.test(t) && t.includes("pull/41") && t.includes("issue-2") && t.includes("issue-3") && /実行中 2/.test(t), "変化の反映");
    const lines = linesOf(now, "issue-1");
    assert.equal(lines.length, 1, `前の表示が残らない:\n${now}`);
    assert.match(lines[0]!, /完了/);
    assert.doesNotMatch(now, /run がありません/);
  });

  it("画面を積まずに書き換える", async () => {
    const root = tmp();
    putStatus(join(root, "issue-1"));
    const f = follow([root]);
    await shows(f, (t) => t.includes("issue-1"), "一覧");
    await sleep(3_500);
    assert.equal(screen(f.out(), 160, 50).text.split("issue-1").length - 1, 1, f.out());
  });

  it("run がすべて無くなっても、終わらずに待ち、また現れたら表示する", async () => {
    const root = tmp();
    putStatus(join(root, "issue-1"));
    const f = follow([root]);
    await shows(f, (t) => t.includes("issue-1"), "一覧");
    rmSync(join(root, "issue-1"), { recursive: true });
    await shows(f, (t) => !t.includes("issue-1"), "消えた run が残らない");
    await sleep(1_500);
    assert.ok(f.alive(), f.out());
    putStatus(join(root, "issue-2"));
    await shows(f, (t) => t.includes("issue-2"), "新しい run");
  });

  it("端末の幅を超える行は切り、折り返さない", async () => {
    const root = tmp();
    putStatus(join(root, `issue-1-${"long".repeat(10)}`), { ...ended("succeeded"), pr: prOf(41) });
    putStatus(join(root, "issue-2"));
    putStop(join(root, "issue-3"));
    const f = follow([root], { cols: 40 });
    await shows(f, (t) => t.includes("issue-3") && t.includes("issue-2"), "一覧", 40);
    await sleep(2_500);
    assert.equal(screen(f.out(), 40, 50).wrapped, 0, f.out());
  });

  it("高さを超える分は件数にまとめ、上の区分から表示する", async () => {
    const root = tmp();
    for (let i = 10; i < 40; i++) putStatus(join(root, `run-${i}`));
    putStop(join(root, "zz-waiting"));
    const f = follow([root], { rows: 10 });
    await shows(f, (t) => /実行中 30/.test(t), "一覧", 160, 10);
    await sleep(2_500);
    const now = screen(f.out(), 160, 10).text;
    assert.match(now, /回答待ち 1.*実行中 30/, "見出しが流れない");
    assert.match(now, /zz-waiting/);
    const visible = now.match(/run-\d\d/g)?.length ?? 0;
    assert.ok(visible > 0 && visible < 30, now);
    const hidden = now.split("\n").filter((l) => !/run-\d\d|zz-waiting|回答待ち/.test(l)).join("\n").match(/(\d+) 件/);
    assert.equal(Number(hidden?.[1]), 30 - visible, now);
  });

  it("端末の大きさが変わっても、新しい幅に収める", async () => {
    const root = tmp();
    putStatus(join(root, `issue-1-${"long".repeat(10)}`));
    putStatus(join(root, "issue-2"));
    const ttyFile = join(tmp(), "tty");
    const f = follow([root], { cols: 120, ttyFile });
    await shows(f, (t) => t.includes("issue-2"), "一覧", 120);
    const r = spawnSync("stty", ["-F", readFileSync(ttyFile, "utf8").trim(), "cols", "40"], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    await sleep(2_500); // 古い幅で書いた分を除く
    const settled = f.out().length;
    await sleep(2_500);
    assert.ok(f.alive(), f.out());
    assert.equal(screen(f.out().slice(settled), 40, 50).wrapped, 0, f.out().slice(settled));
    assert.match(screen(f.out(), 40, 50).text, /issue-2/);
  });

  it("Ctrl+C で、終了コード 0 で終わり、カーソルが元に戻る。run のファイルは変えない", async () => {
    const root = tmp();
    putStatus(join(root, "issue-1"));
    putStop(join(root, "issue-2"));
    const before = snapshot(root);
    const f = follow([root]);
    await shows(f, (t) => t.includes("issue-2"), "一覧");
    await sleep(1_200);
    const { code } = await f.interrupt();
    assert.equal(code, 0, f.out());
    const cursor = f.out().match(/\x1b\[\?25[lh]/g);
    if (cursor) assert.equal(cursor.at(-1), "\x1b[?25h");
    assert.deepEqual(snapshot(root), before);
  });
});
