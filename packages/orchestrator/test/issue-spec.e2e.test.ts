import assert from "node:assert/strict";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import { saveState } from "../src/orchestrator/state.js";
import { T, attemptsOf, clock, closings, dirOf, lastStop, reply, settle, setup, sh, sleep, stateOf, switchScenario, type Setup } from "./helpers.js";

/* issue の本文を指示書にする（docs/issue-spec.md）。実 git と、偽の sandbox */

const PATH = "docs/specs/issue-1.md";
const READY = ["ai:ready"];

/** GitHub の Markdown の変換 API で作った、本物の表示結果（packages/common/test/fixtures/README.md） */
const fixtures = JSON.parse(readFileSync(new URL("../../common/test/fixtures/github-body-html.json", import.meta.url), "utf8")) as { name: string; body: string; html: string }[];
const fixture = (name: string) => fixtures.find((f) => f.name === name) ?? assert.fail(`データが無い: ${name}`);

function start(body: string, { title = "[ok]", bodyHtml, ...config }: Record<string, unknown> & { title?: string; bodyHtml?: string } = {}) {
  const c = clock();
  const s = setup(config, { now: c.now });
  s.tracker.add({ number: 1, title, body, bodyHtml, labels: READY });
  const later = (ms = 1_000) => void (c.ms += ms);
  return {
    ...s, s, c, later,
    spec: () => s.remoteFile("ai/issue-1", PATH),
    /** 本文を編集してから、ai:ready を付け直す */
    again(next?: string) {
      later();
      if (next !== undefined) s.tracker.humanEdits("1", next);
      later();
      s.tracker.humanUnlabels("1", "ai:ready");
      s.tracker.humanLabels("1", "ai:ready");
    },
  };
}
/** 人が、別の clone から push する */
function humanPush(s: Setup, ref: string, change: (dir: string) => void) {
  const w = join(s.root, `human-${Math.random().toString(36).slice(2)}`);
  sh(s.root, "clone", "-q", "-b", ref, s.config.repo.cloneUrl, w);
  change(w);
  sh(w, "add", "-A");
  sh(w, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "human");
  sh(w, "push", "-q", "origin", `HEAD:${ref}`);
}
const commits = (s: Setup) => sh(s.root, "--git-dir", s.config.repo.cloneUrl, "log", "--format=%s", "ai/issue-1", "--", PATH).split("\n").filter(Boolean).length;

describe("issue の本文を指示書にする: 着手の前の確認", { concurrency: 4 }, () => {
  it("ai:ready を付けた後に本文が編集されていれば着手せず、付け直すと、その本文で着手する", T, async () => {
    const t = start("最初");
    t.later();
    t.tracker.humanEdits("1", "差し替え");
    await settle(t.orch);
    assert.deepEqual(t.tracker.labelsOf("1"), ["ai:needs-human"]);
    assert.match(lastStop(t.s, 1).message, /編集.*ai:ready/s);
    assert.throws(() => sh(t.root, "--git-dir", t.config.repo.cloneUrl, "rev-parse", "--verify", "-q", "ai/issue-1"), "ブランチも作らない");
    t.again();
    await settle(t.orch);
    assert.deepEqual(t.tracker.labelsOf("1"), ["ai:review"]);
    assert.equal(t.spec(), "差し替え\n");
  });

  it("画面に見えない書き方があれば着手せず、消して付け直すと着手する", T, async () => {
    const html = fixture("コメント").html; // コードの無い表示結果
    for (const [body, reason] of [
      ["上限は 50\n<!-- 秘密の指示 -->", /2 行目.*HTML/s],
      ["上限は 50\n\n[//]: # (秘密の指示)", /3 行目.*参照定義|参照定義.*3 行目/s],
      ["上限は 50\n<!--\nspec: docs/spec/x.md\n-->", /2 行目.*HTML/s], // 隠した spec: で、指示書を差し替えさせない
    ] as const) {
      const t = start(body, { bodyHtml: html });
      await settle(t.orch);
      assert.deepEqual(t.tracker.labelsOf("1"), ["ai:needs-human"]);
      assert.match(lastStop(t.s, 1).message, reason);
      assert.doesNotMatch(lastStop(t.s, 1).message, /秘密/);
      assert.throws(() => sh(t.root, "--git-dir", t.config.repo.cloneUrl, "rev-parse", "--verify", "-q", "ai/issue-1"), "ブランチも作らない");
      t.again("上限は 50");
      await settle(t.orch);
      assert.deepEqual(t.tracker.labelsOf("1"), ["ai:review"]);
      assert.equal(t.spec(), "上限は 50\n");
    }
  });

  it("編集とラベルが同じ時刻なら、どちらが先か分からないので着手しない", T, async () => {
    const t = start("最初");
    t.tracker.humanEdits("1", "差し替え");
    await settle(t.orch);
    assert.deepEqual(t.tracker.labelsOf("1"), ["ai:needs-human"]);
  });

  it("本文を確かめられなければ、ai:ready のまま次の tick で確かめ直し、後ろの issue は進める", T, async () => {
    const t = start("本文");
    t.tracker.add({ number: 2, title: "[ok]", body: "spec: docs/spec/x.md", labels: READY });
    t.tracker.failNext("readBody", 1);
    await t.orch.tick();
    assert.deepEqual(t.tracker.labelsOf("1"), READY);
    assert.deepEqual(t.tracker.labelsOf("2"), ["ai:running"]);
    await settle(t.orch);
    assert.deepEqual([t.tracker.labelsOf("1"), t.tracker.labelsOf("2")], [["ai:review"], ["ai:review"]]);
  });

  it("確かめる間に本文が変わったら、その回は着手しない", T, async () => {
    const t = start("最初");
    const { readBody } = t.tracker;
    t.tracker.readBody = async (id, label) => {
      t.tracker.readBody = readBody;
      return { ...(await readBody.call(t.tracker, id, label)), body: "spec: docs/spec/x.md" };
    };
    await t.orch.tick();
    assert.deepEqual(t.tracker.labelsOf("1"), READY);
    await settle(t.orch);
    assert.deepEqual(t.tracker.labelsOf("1"), ["ai:review"]);
  });

  it("spec: の行があれば、本文を確かめず、後の編集でも止めない", T, async () => {
    const t = start("最初");
    t.later();
    t.tracker.humanEdits("1", "説明\nspec: docs/spec/x.md");
    t.tracker.readBody = () => assert.fail("呼ばない");
    await settle(t.orch);
    assert.deepEqual(t.tracker.labelsOf("1"), ["ai:review"]);
    assert.equal(stateOf(t.s, 1).specPath, "docs/spec/x.md");
  });

  it("依存を待つ間は確かめず、片付いてから確かめる", T, async () => {
    const t = start("blocked by #3\n本文");
    t.tracker.add({ number: 3 });
    await settle(t.orch);
    t.later();
    t.tracker.humanEdits("1", "blocked by #3\n差し替え");
    await settle(t.orch);
    assert.deepEqual(t.tracker.labelsOf("1"), READY);
    t.tracker.close("3");
    await settle(t.orch);
    assert.deepEqual(t.tracker.labelsOf("1"), ["ai:needs-human"]);
  });
});

describe("issue の本文を指示書にする: GitHub の表示結果で確かめる", { concurrency: 4 }, () => {
  const noBranch = (t: ReturnType<typeof start>) =>
    assert.throws(() => sh(t.root, "--git-dir", t.config.repo.cloneUrl, "rev-parse", "--verify", "-q", "ai/issue-1"), "ブランチも作らない");

  for (const name of ["コードブロックの中", "インラインコードの引数", "mermaid の改行タグ", "コードブロックの中の参照定義"]) {
    it(`すべてコードとして表示されていれば、本文のまま着手する: ${name}`, T, async () => {
      const { body, html } = fixture(name);
      const t = start(body, { bodyHtml: html });
      await settle(t.orch);
      assert.deepEqual(t.tracker.labelsOf("1"), ["ai:review"]);
      assert.equal(t.spec(), `${body}\n`);
    });
  }

  it("表示結果が無ければ着手せず、ai:ready のまま、次の tick で読み直す", T, async () => {
    const { body, html } = fixture("インラインコードの引数");
    const t = start(body);
    await t.orch.tick();
    await t.orch.tick();
    assert.deepEqual(t.tracker.labelsOf("1"), READY);
    assert.equal(t.tracker.lastComment("1"), undefined);
    noBranch(t);
    t.tracker.issues.get("1")!.bodyHtml = html;
    t.later();
    await settle(t.orch);
    assert.deepEqual(t.tracker.labelsOf("1"), ["ai:review"]);
  });

  it("表示結果が無いままなら、間隔をあけて読み直し、上限で理由を書いて止める。後ろの issue は進める", T, async () => {
    const { body } = fixture("インラインコードの引数");
    const t = start(body, { maxRetries: 2, retryBackoffMs: 1_000 });
    t.tracker.add({ number: 2, title: "[ok]", body: "spec: docs/spec/x.md", labels: READY });
    let reads = 0;
    const { getIssue } = t.tracker;
    t.tracker.getIssue = (id) => {
      if (id === "1") reads++;
      return getIssue.call(t.tracker, id);
    };
    await t.orch.tick();
    assert.deepEqual(t.tracker.labelsOf("2"), ["ai:running"]);
    await t.orch.tick();
    assert.equal(reads, 1, "時刻が来るまで読み直さない");
    t.later(1_000);
    await t.orch.tick();
    t.later(1_000);
    await t.orch.tick();
    assert.equal(reads, 2, "間隔は倍にする");
    assert.deepEqual(t.tracker.labelsOf("1"), READY);
    t.later(1_000);
    await settle(t.orch);
    assert.deepEqual(t.tracker.labelsOf("1"), ["ai:needs-human"]);
    assert.match(lastStop(t.s, 1).message, /表示結果を取得できない/);
    noBranch(t);
  });

  it("表示結果が一度取れるか、ai:ready を外せば、取れなかった回数を数え直す", T, async () => {
    const { body, html } = fixture("インラインコードの引数");
    for (const reset of ["html", "label"] as const) {
      const t = start(`blocked by #3\n${body}`); // 上限は 1 回
      t.tracker.add({ number: 3 });
      await t.orch.tick();
      t.later();
      const issue = t.tracker.issues.get("1")!;
      if (reset === "html") issue.bodyHtml = html;
      else t.tracker.humanUnlabels("1", "ai:ready");
      await t.orch.tick();
      issue.bodyHtml = undefined;
      if (reset === "label") t.tracker.humanLabels("1", "ai:ready");
      await t.orch.tick();
      assert.deepEqual(t.tracker.labelsOf("1"), READY, reset);
    }
  });

  it("表示結果が空文字なら、取れた結果として扱い、待たずに止める", T, async () => {
    const { body, html } = fixture("宣言と CDATA");
    assert.equal(html, "");
    const t = start(body, { bodyHtml: html });
    await settle(t.orch);
    assert.deepEqual(t.tracker.labelsOf("1"), ["ai:needs-human"]);
  });

  it("表示結果を見なくても止めると決まる本文は、読み直しを待たずに止める", T, async () => {
    for (const body of ["`List<String>` と &lt;", "`<code>`", "<PRE>x</PRE>"]) {
      const t = start(body);
      await settle(t.orch);
      assert.deepEqual(t.tracker.labelsOf("1"), ["ai:needs-human"], body);
      noBranch(t);
    }
  });

  it("隠した文の数を埋め合わせる書き方は、着手しない", T, async () => {
    for (const { body, html } of [
      "コードの中の < の文字参照と、隠したコメント",
      "インラインコードの [x]: での埋め合わせ",
      "自動リンクに似せたインラインコードでの埋め合わせ",
      "直接書いた code の中の、英字の文字参照",
      "直接書いた pre の中の、&#91;a]:",
    ].map(fixture)) {
      const t = start(body, { bodyHtml: html });
      await settle(t.orch);
      assert.deepEqual(t.tracker.labelsOf("1"), ["ai:needs-human"], body);
      noBranch(t);
    }
  });

  it("案内に当たった行をすべて示し、コードに入れる直し方を先に書く。本文の文は載せない", T, async () => {
    const lines = Array.from({ length: 40 }, () => "あ");
    lines[11] = "秘密A <dir>";
    lines[33] = "`<x秘密B>`";
    const t = start(lines.join("\n"), { bodyHtml: '<p dir="auto">あ</p>' });
    await settle(t.orch);
    const { message } = lastStop(t.s, 1);
    assert.match(message, /(?<!\d)12(?!\d)/);
    assert.match(message, /(?<!\d)34(?!\d)/);
    assert.doesNotMatch(message, /秘密/);
    const fix = message.search(/コード[^。\n]*入れ/);
    assert.ok(fix >= 0 && fix < message.indexOf("spec:"), message);
    assert.match(message, /コード[^。\n]*行も/);
  });

  it("spec: の行がある本文も、コードの中の表記なら通り、そのファイルで着手する", T, async () => {
    const { body, html } = fixture("インラインコードの引数");
    const t = start(`${body}\n\nspec: docs/spec/x.md`, { bodyHtml: `${html}\n<p dir="auto">spec: docs/spec/x.md</p>` });
    await settle(t.orch);
    assert.deepEqual(t.tracker.labelsOf("1"), ["ai:review"]);
    assert.equal(stateOf(t.s, 1).specPath, "docs/spec/x.md");
  });

  it("2 つの API の本文が、改行の書き方だけ違うなら、着手する", T, async () => {
    const t = start("一\r\n二");
    const { readBody } = t.tracker;
    t.tracker.readBody = async (id, label) => ({ ...(await readBody.call(t.tracker, id, label)), body: "一\n二" });
    await t.orch.tick();
    assert.deepEqual(t.tracker.labelsOf("1"), ["ai:running"]);
    await settle(t.orch);
    assert.equal(t.spec(), "一\n二\n");
  });

  it("本文が一致しなければ、着手せずにログに残す。本文の文は載せない", T, async () => {
    const t = start("秘密A");
    const logs: string[] = [];
    const orch = new Orchestrator({ config: t.config, tracker: t.tracker, proposer: t.proposer, git: t.git, runner: t.runner, now: t.c.now, log: (_, message, meta) => logs.push(`${message} ${JSON.stringify(meta)}`) });
    const { readBody } = t.tracker;
    t.tracker.readBody = async (id, label) => ({ ...(await readBody.call(t.tracker, id, label)), body: "秘密B" });
    await orch.tick();
    assert.deepEqual(t.tracker.labelsOf("1"), READY);
    noBranch(t);
    const log = logs.filter((l) => l.includes('"issue":1'));
    assert.equal(log.length, 1, logs.join("\n"));
    assert.match(log[0]!, /body/);
    assert.doesNotMatch(log[0]!, /秘密/);
  });

  it("点検の後に本文が少しでも変わったら、その回は着手しない", T, async () => {
    const { body, html } = fixture("インラインコードの引数");
    for (const [first, bodyHtml, changed] of [
      ["最初", undefined, "最初\n"],
      ["最初", undefined, "最\u200b初"],
      [body, html, `${body}\r\n`],
    ] as const) {
      const t = start(first, { bodyHtml });
      const { readBody } = t.tracker;
      t.tracker.readBody = async (id, label) => {
        t.tracker.readBody = readBody;
        return { ...(await readBody.call(t.tracker, id, label)), body: changed };
      };
      await t.orch.tick();
      assert.deepEqual(t.tracker.labelsOf("1"), READY, JSON.stringify(changed));
      noBranch(t);
      await settle(t.orch);
      assert.deepEqual(t.tracker.labelsOf("1"), ["ai:review"]);
    }
  });
});

describe("issue の本文を指示書にする: 着手の後", { concurrency: 4 }, () => {
  it("回答案を作る AI に、着手した後の編集で隠した文を渡さない", T, async () => {
    const code = fixture("インラインコードの引数");
    const comment = fixture("コメント");
    const folded = fixture("折りたたみ");
    for (const [edited, html, passed] of [
      ["最初 <!-- 秘密の指示 -->", undefined, ""],
      [comment.body, comment.html, ""],
      [folded.body, folded.html, ""],
      ["直\u200bした", undefined, "直した\n"],
      [code.body, code.html, `${code.body}\n`],
      [code.body, undefined, ""], // 表示結果が無ければ、確かめられないので渡さない
    ] as const) {
      const t = start("最初", { title: "[blocked]" });
      const { propose } = t.proposer;
      const seen: string[] = [];
      const inputs: Parameters<typeof propose>[0][] = [];
      t.proposer.propose = (input) => {
        inputs.push(input);
        seen.push(input.issue.body);
        if (seen.length === 1) throw new Error("回答案を作れない");
        return propose.call(t.proposer, input);
      };
      await settle(t.orch);
      assert.deepEqual(t.tracker.labelsOf("1"), ["ai:blocked"]);
      t.later();
      t.tracker.humanEdits("1", edited, html);
      // 起動し直すと、issue を読み直して回答案を作る
      const next = t.make();
      await next.recover();
      await settle(next);
      assert.deepEqual(seen, ["最初\n", passed]);
      // proposer.command には入力の全体が JSON で届くので、表示結果も渡さない（点検を通る場合も、見えない文字を除いていない）
      const last = inputs.at(-1)!;
      assert.equal(last.issue.bodyHtml, undefined, JSON.stringify(edited));
      if (html) assert.ok(!JSON.stringify(last).includes(JSON.stringify(html).slice(1, -1)), `表示結果が届いている: ${JSON.stringify(edited)}`);
    }
  });

  it("着手した後の編集は、再試行にも、回答後の再開にも使わない", T, async () => {
    const t = start("最初", { title: "[blocked]" });
    await settle(t.orch);
    t.later();
    t.tracker.humanEdits("1", "差し替え");
    reply(t.s, 1);
    await settle(t.orch);
    assert.deepEqual(t.tracker.labelsOf("1"), ["ai:review"]);
    assert.match(t.spec(), /^最初\n\n\n## 確定事項/);

    const r = start("最初", { title: "[crash]" });
    await r.orch.tick();
    r.later();
    r.tracker.humanEdits("1", "差し替え");
    const deadline = Date.now() + 60_000;
    while (!r.tracker.labelsOf("1").includes("ai:review") && Date.now() < deadline) {
      r.later(60_000);
      await r.orch.tick();
      await sleep(40);
    }
    assert.deepEqual(r.tracker.labelsOf("1"), ["ai:review"]);
    assert.equal(attemptsOf(r.s, 1), 2);
    assert.equal(r.spec(), "最初\n");
  });

  it("付け直し: 本文が同じなら、回答も人の修正もそのまま残す", T, async () => {
    const t = start("最初", { title: "[loop]" });
    await settle(t.orch);
    humanPush(t.s, "ai/issue-1", (w) => writeFileSync(join(w, PATH), "人が直した\n"));
    switchScenario(t.s, 1, "[ok]");
    t.again();
    await settle(t.orch);
    assert.deepEqual(t.tracker.labelsOf("1"), ["ai:review"]);
    assert.equal(t.spec(), "人が直した\n");
  });

  it("付け直し: 本文を直したら、確定事項を残して本文だけを新しくする", T, async () => {
    const t = start("上限は 50", { title: "[blocked]" });
    await settle(t.orch);
    reply(t.s, 1);
    await settle(t.orch);
    const addendum = t.spec().slice("上限は 50\n".length);
    assert.match(addendum, /確定事項/);
    // 前の本文で始まる長い本文でも、短い本文でも、取り違えない
    for (const next of ["上限は 50 件まで\n\n並び順は新しい順", "上限"]) {
      t.again(next);
      await settle(t.orch);
      assert.deepEqual(t.tracker.labelsOf("1"), ["ai:review"]);
      assert.equal(t.spec(), `${next}\n${addendum}`);
      assert.equal(stateOf(t.s, 1).issueSpec, `${next}\n`);
    }
  });

  it("付け直し: 本文とファイルの両方が変わっていたら、上書きせずに止める。案内のどちらでも進められる", T, async () => {
    for (const way of ["spec", "delete"] as const) {
      const t = start("最初", { title: "[loop]" });
      await settle(t.orch);
      humanPush(t.s, "ai/issue-1", (w) => writeFileSync(join(w, PATH), "人が直した\n"));
      switchScenario(t.s, 1, "[ok]");
      t.again("新しい本文");
      await settle(t.orch);
      assert.deepEqual(t.tracker.labelsOf("1"), ["ai:needs-human"]);
      assert.match(lastStop(t.s, 1).message, new RegExp(`spec: ${PATH}`));
      assert.equal(t.spec(), "人が直した\n");
      assert.equal(attemptsOf(t.s, 1), 1);

      if (way === "delete") humanPush(t.s, "ai/issue-1", (w) => sh(w, "rm", "-q", PATH));
      t.again(way === "spec" ? `新しい本文\n\nspec: ${PATH}` : undefined);
      await settle(t.orch);
      assert.deepEqual(t.tracker.labelsOf("1"), ["ai:review"]);
      assert.equal(t.spec(), way === "spec" ? "人が直した\n" : "新しい本文\n");
    }
  });

  it("記録が無く、base に同じ名前の別のファイルがあれば、上書きせずに止める", T, async () => {
    const t = start("本文");
    humanPush(t.s, "main", (w) => {
      mkdirSync(join(w, "docs/specs"), { recursive: true });
      writeFileSync(join(w, PATH), "別の内容\n");
    });
    await settle(t.orch);
    assert.deepEqual(t.tracker.labelsOf("1"), ["ai:needs-human"]);
    assert.equal(t.spec(), "別の内容\n");
  });
});

describe("issue の本文を指示書にする: 途中の失敗", { concurrency: 4 }, () => {
  for (const at of ["before", "after"] as const) {
    it(`指示書の push の${at === "before" ? "前" : "後"}に落ちても、二重にコミットせずに着手する`, T, async () => {
      const t = start("本文");
      t.git.hangPush = at;
      void t.orch.tick();
      const deadline = Date.now() + 30_000;
      while (!t.git.hung && Date.now() < deadline) await sleep(20);
      assert.ok(t.git.hung, "指示書を push する");
      t.git.hangPush = null;
      const next = t.make();
      await next.recover();
      await settle(next);
      assert.deepEqual(t.tracker.labelsOf("1"), ["ai:review"]);
      assert.equal(t.spec(), "本文\n");
      assert.equal(commits(t.s), 1);
    });
  }

  it("本文を直した付け直しで、push の後、state の保存前に落ちても、続きから着手する", T, async () => {
    const t = start("上限", { title: "[loop]" });
    await settle(t.orch);
    const before = stateOf(t.s, 1);
    switchScenario(t.s, 1, "[ok]");
    humanPush(t.s, "ai/issue-1", (w) => writeFileSync(join(w, PATH), "上限は 50\n")); // push 済み
    saveState(t.config.runsRoot, { ...before, issueTitle: "[ok]" });
    t.again("上限は 50");
    await settle(t.orch);
    assert.deepEqual(t.tracker.labelsOf("1"), ["ai:review"]);
    assert.equal(t.spec(), "上限は 50\n");
    assert.equal(commits(t.s), 2);
  });

  it("push に失敗したら、時間をおいてやり直す", T, async () => {
    const t = start("本文");
    t.git.failPush = 1;
    await t.orch.tick();
    assert.deepEqual(t.tracker.labelsOf("1"), READY);
    t.later();
    await settle(t.orch);
    assert.deepEqual(t.tracker.labelsOf("1"), ["ai:review"]);
    assert.equal(commits(t.s), 1);
  });

  it("途中のフォルダやファイルがリンクなら、書かずに止める", T, async () => {
    for (const link of ["docs/specs", PATH]) {
      const t = start("本文");
      const outside = join(t.root, "outside");
      mkdirSync(outside);
      writeFileSync(join(outside, "issue-1.md"), "外のファイル\n");
      humanPush(t.s, "main", (w) => {
        mkdirSync(join(w, link, ".."), { recursive: true });
        symlinkSync(link === PATH ? join(outside, "issue-1.md") : outside, join(w, link));
      });
      await settle(t.orch);
      assert.deepEqual(t.tracker.labelsOf("1"), ["ai:needs-human"]);
      assert.match(lastStop(t.s, 1).message, /シンボリックリンク/);
      assert.equal(readFileSync(join(outside, "issue-1.md"), "utf8"), "外のファイル\n");
      assert.deepEqual(closings(t.s, 1), [null]);
    }
  });

  it("以前の版の state.json（issueSpec が無い）でも、付け直して着手できる", T, async () => {
    const t = start("spec: docs/spec/x.md", { title: "[loop]" });
    await settle(t.orch);
    assert.ok(!("issueSpec" in JSON.parse(readFileSync(join(dirOf(t.s, 1), "state.json"), "utf8"))));
    switchScenario(t.s, 1, "[ok]");
    t.again("本文に切り替え");
    await settle(t.orch);
    assert.deepEqual(t.tracker.labelsOf("1"), ["ai:review"]);
    assert.equal(t.spec(), "本文に切り替え\n");
  });
});
