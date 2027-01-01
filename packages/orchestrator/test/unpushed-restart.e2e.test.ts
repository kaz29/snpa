import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { readStops } from "@snpa/common";
import { GitTimeoutError } from "../src/orchestrator/git.js";
import { T, attemptsOf, body, dirOf, lastStop, reply, settle, setup, sh, stateOf, type Setup } from "./helpers.js";

/* push していないコミットや書きかけが残った run の停止と、ai:ready の付け直し（docs/orchestrator.md） */

const BRANCH = "ai/issue-1";
const NOT_PUSHED = /作業ブランチを push できませんでした/;
const workOf = (s: Setup) => join(dirOf(s, 1), "work");

function add(s: Setup, title: string) {
  s.tracker.add({ number: 1, title, body, labels: ["ai:ready"] });
}

/** 人が別の clone から、作業ブランチにコミットを push する */
function humanPush(s: Setup) {
  const w = join(s.root, "human");
  sh(s.root, "clone", "-q", "-b", BRANCH, s.config.repo.cloneUrl, w);
  writeFileSync(join(w, "docs/spec/x.md"), "# 直した仕様\n");
  sh(w, "-c", "user.name=h", "-c", "user.email=h@h", "commit", "-qam", "仕様を直す");
  sh(w, "push", "-q");
}

/** 停止を記録する前に push していることを確かめるため、push した時点の停止の数を残す */
function watchPush(s: Setup) {
  const stopsAtPush: number[] = [];
  const push = s.git.push.bind(s.git);
  s.git.push = async (wd, branch, timeoutMs) => {
    stopsAtPush.push(readStops(dirOf(s, 1)).length);
    assert.ok(timeoutMs !== undefined && timeoutMs <= 60_000, "ほかの run を長く待たせない");
    await push(wd, branch, timeoutMs);
  };
  return stopsAtPush;
}

/** 無応答で、再試行を使い切って止まった run。1 回目のコミットは sandbox が push していない */
async function stalled(over: Record<string, unknown> = {}) {
  const s = setup({ sandbox: { stallTimeoutMs: 6_000 }, maxRetries: 0, ...over });
  add(s, "[stop]");
  return s;
}

async function restart(s: Setup) {
  s.tracker.humanLabels("1", "ai:ready");
  await settle(s.orch);
}

describe("resume で続けられる停止の前に、作業ブランチを push する", { concurrency: 3 }, () => {
  it("無応答で止まった run に ai:ready を付け直しても、途中のコミットが作業ブランチとリモートに残る", T, async () => {
    const s = await stalled();
    const stopsAtPush = watchPush(s);
    await settle(s.orch);
    assert.equal(lastStop(s, 1).kind, "failed");
    assert.deepEqual(stopsAtPush, [0], "停止を記録する前に push する");
    assert.equal(s.remoteFile(BRANCH, "partial.txt"), "途中\n");
    assert.doesNotMatch(lastStop(s, 1).message, NOT_PUSHED);

    await restart(s);
    assert.deepEqual(s.tracker.labelsOf("1"), ["ai:review"]);
    assert.equal(s.remoteFile(BRANCH, "partial.txt"), "途中\n");
    assert.match(sh(workOf(s), "log", "--format=%s"), /途中までの作業/);
  });

  for (const [name, title, kind] of [
    ["再試行しない失敗", "[partial_fatal]", "failed"],
    ["中断", "[partial_cancelled]", "needs_human"],
  ] as const) {
    it(`${name}で止まるときも push する`, T, async () => {
      const s = setup();
      add(s, title);
      const stopsAtPush = watchPush(s);
      await settle(s.orch);
      assert.deepEqual([lastStop(s, 1).kind, attemptsOf(s, 1)], [kind, 1]);
      assert.deepEqual(stopsAtPush, [0]);
      assert.equal(s.remoteFile(BRANCH, "partial.txt"), "途中\n");
      assert.doesNotMatch(lastStop(s, 1).message, NOT_PUSHED);
    });
  }

  it("起動の失敗で止まるときも push する", T, async () => {
    const s = await stalled({ maxRetries: 1 });
    await s.orch.tick();
    s.runner.start = () => {
      throw new Error("start failed");
    };
    await settle(s.orch);
    assert.match(lastStop(s, 1).message, /起動できませんでした.*start failed/);
    assert.equal(s.remoteFile(BRANCH, "partial.txt"), "途中\n");
    assert.doesNotMatch(lastStop(s, 1).message, NOT_PUSHED);
  });

  it("取り込みが時間切れで止まるときは、push を試さずに案内を書く", T, async () => {
    const s = await stalled({ maxRetries: 1 });
    await s.orch.tick();
    const stopsAtPush = watchPush(s);
    s.git.syncBranch = async () => {
      throw new GitTimeoutError("git fetch が 600 秒以内に終わりませんでした");
    };
    await settle(s.orch);
    assert.match(lastStop(s, 1).message, /起動できませんでした.*git fetch が 600 秒以内/);
    assert.deepEqual(stopsAtPush, []);
    assert.match(lastStop(s, 1).message, /push していません[^]*issue-1\/work[^]*ai:ready/);
  });

  it("コミットする内容に認証情報があって止まるときは、push せずに案内を書く", T, async () => {
    const s = setup();
    add(s, "[partial_token]");
    const stopsAtPush = watchPush(s);
    await settle(s.orch);
    assert.equal(lastStop(s, 1).kind, "failed");
    assert.deepEqual(stopsAtPush, []);
    assert.throws(() => s.remoteFile(BRANCH, "partial.txt"));
    assert.match(lastStop(s, 1).message, /push していません[^]*issue-1\/work[^]*ai:ready/);
  });

  it("push に失敗しても停止を記録して案内を書き、付け直すとリモートの内容から始める", T, async () => {
    for (const [title, label] of [
      ["[partial_fatal]", "ai:failed"],
      ["[partial_cancelled]", "ai:needs-human"],
    ] as const) {
      const s = setup();
      add(s, title);
      s.git.failPush = 1;
      await settle(s.orch);
      const { message, allowedActions } = lastStop(s, 1);
      assert.deepEqual([s.tracker.labelsOf("1"), allowedActions, stateOf(s, 1).status], [[label], ["resume", "abort"], "waiting_human"], title);
      assert.match(message, /作業ブランチを push できませんでした: push failed\n[^]*issue-1\/work/);
      assert.match(message, /ai:ready/, "付け直すとどうなるかも書く");
      assert.match(message, /外れ/);

      await restart(s);
      assert.deepEqual(s.tracker.labelsOf("1"), ["ai:review"], title);
      assert.throws(() => s.remoteFile(BRANCH, "partial.txt"), "手元にだけあったコミットは、作業ブランチから外れる");
    }
  });

  it("人の push と分かれていたら、force せずに止めて案内を書く", T, async () => {
    const s = await stalled({ maxRetries: 1, retryBackoffMs: 1 });
    await s.orch.tick();
    // 再試行の前の取り込みの直前に、人が push する
    const sync = s.git.syncBranch.bind(s.git);
    let pushed = false;
    s.git.syncBranch = async (wd, branch) => {
      if (!pushed) {
        pushed = true;
        humanPush(s);
      }
      await sync(wd, branch);
    };
    await settle(s.orch);
    assert.match(lastStop(s, 1).message, /起動できませんでした/);
    assert.match(lastStop(s, 1).message, NOT_PUSHED);
    assert.equal(s.remoteFile(BRANCH, "docs/spec/x.md"), "# 直した仕様\n");
    assert.throws(() => s.remoteFile(BRANCH, "partial.txt"));
  });
});

describe("書きかけの変更が残った run", { concurrency: 2 }, () => {
  function leave(s: Setup) {
    writeFileSync(join(workOf(s), "docs/spec/x.md"), "書きかけ\n");
    writeFileSync(join(workOf(s), "leftover.txt"), "書きかけ\n");
  }

  it("ai:ready を付け直すと、書きかけを捨てて準備に成功する", T, async () => {
    const s = setup();
    add(s, "[partial_fatal]");
    await settle(s.orch);
    leave(s);
    const setupHash = join(dirOf(s, 1), "out", "setup-hash");
    writeFileSync(setupHash, "x");
    humanPush(s); // 書きかけのままでは切り替えられない状態にする

    await restart(s);
    assert.deepEqual([s.tracker.labelsOf("1"), attemptsOf(s, 1)], [["ai:review"], 2]);
    assert.equal(existsSync(join(workOf(s), "leftover.txt")), false);
    assert.equal(readFileSync(join(workOf(s), "docs/spec/x.md"), "utf8"), "# 直した仕様\n");
    assert.equal(sh(workOf(s), "stash", "list"), "");
    assert.equal(existsSync(setupHash), false, "setup が作ったファイルも捨てたかもしれないので、やり直させる");
  });

  it("resume で続けるときは、書きかけを残す", T, async () => {
    const s = setup();
    add(s, "[partial_fatal]");
    await settle(s.orch);
    leave(s);
    reply(s, 1);
    await settle(s.orch);
    assert.deepEqual(s.tracker.labelsOf("1"), ["ai:review"]);
    assert.equal(readFileSync(join(workOf(s), "leftover.txt"), "utf8"), "書きかけ\n");
    assert.equal(readFileSync(join(workOf(s), "docs/spec/x.md"), "utf8"), "書きかけ\n");
  });
});
