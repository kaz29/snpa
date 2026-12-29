/** `snpa reply <runsRoot>` の一覧の表示（docs/specs/issue-169.md）。画面の文と、案内したコマンドだけを見る */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { readReplies, writeDraft, writeReceipt, writeReply, writeStop, type Stop } from "@snpa/common";

const SCRIPT = resolve(import.meta.dirname, "../scripts/reply.ts");
const NODE_ARGS = ["--import", import.meta.resolve("tsx"), SCRIPT];
const createdAt = "2026-12-28T00:00:00Z";
/** タブと改行を除く制御文字と、双方向制御文字 */
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;

/** 端末の色の指定に左右されないようにする */
function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, TERM: "xterm-256color" };
  for (const name of ["NO_COLOR", "FORCE_COLOR", "NODE_DISABLE_COLORS", "COLUMNS"]) delete env[name];
  return { ...env, ...extra };
}

const tmp = () => mkdtempSync(join(tmpdir(), "reply-display-"));

/** `snpa reply` として呼べる入口を PATH に置く */
const bin = tmp();
const sq = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
writeFileSync(join(bin, "snpa"), `#!/bin/sh\n[ "$1" = reply ] || exit 99\nshift\nexec ${[process.execPath, ...NODE_ARGS].map(sq).join(" ")} "$@"\n`);
chmodSync(join(bin, "snpa"), 0o755);

/** 端末でない（パイプ）ときの表示 */
function show(root: string, { cwd, env }: { cwd?: string; env?: Record<string, string> } = {}): string {
  const r = spawnSync(process.execPath, [...NODE_ARGS, root], { cwd, encoding: "utf8", env: cleanEnv(env) });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

/** 疑似端末は util-linux の script で作る（CI の ubuntu にはある） */
const noPty = /util-linux/.test(spawnSync("script", ["--version"], { encoding: "utf8" }).stdout ?? "") ? false : "util-linux の script がありません";

/** 幅 cols の端末での表示。行末の CR は除く */
async function showTty(root: string, cols: number, env: Record<string, string> = {}): Promise<string> {
  const command = `stty cols ${cols} rows 50; exec ${[process.execPath, ...NODE_ARGS, root].map(sq).join(" ")}`;
  const child = spawn("script", ["-qfec", command, "/dev/null"], { env: { ...cleanEnv(env), SHELL: "/bin/sh" } });
  let out = "";
  child.stdout.setEncoding("utf8").on("data", (d: string) => (out += d));
  const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
  const code = await new Promise<number | null>((r) => child.on("close", r));
  clearTimeout(timer);
  assert.equal(code, 0, out);
  return out.replaceAll("\r\n", "\n");
}

/* ---------------------------- 表示を読み解く ---------------------------- */

const strip = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");
const indentOf = (line: string) => line.length - line.trimStart().length;
const squash = (text: string) => strip(text).replace(/\s+/g, "");

/** 端末での桁数。全角と絵文字は 2 桁、タブは次の 8 の倍数まで */
function width(line: string): number {
  let w = 0;
  for (const char of strip(line)) {
    const c = char.codePointAt(0)!;
    if (c === 0x09) w += 8 - (w % 8);
    else if (c === 0x200d || (c >= 0xfe00 && c <= 0xfe0f) || (c >= 0x300 && c <= 0x36f)) continue;
    else if ((c >= 0x1100 && c <= 0x115f) || (c >= 0x2e80 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7a3) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xfe30 && c <= 0xfe4f) || (c >= 0xff00 && c <= 0xff60) || (c >= 0xffe0 && c <= 0xffe6) || c >= 0x1f300) w += 2;
    else w += 1;
  }
  return w;
}

interface Style {
  bold: boolean;
  fg: number | null;
}
/** 行ごとに、色の指定を除いた文と、各文字に効いている見た目を返す。色は行をまたいで効くので、通して読む */
function styled(out: string): { text: string; styles: Style[] }[] {
  let style: Style = { bold: false, fg: null };
  return out.split("\n").map((line) => {
    let text = "";
    const styles: Style[] = [];
    for (const part of line.split(/(\x1b\[[0-9;]*m)/)) {
      const sgr = /^\x1b\[([0-9;]*)m$/.exec(part);
      if (!sgr) {
        text += part;
        for (let i = 0; i < part.length; i++) styles.push(style);
        continue;
      }
      for (const n of (sgr[1] || "0").split(";").map(Number)) {
        if (n === 0) style = { bold: false, fg: null };
        else if (n === 1) style = { ...style, bold: true };
        else if (n === 22) style = { ...style, bold: false };
        else if ((n >= 30 && n <= 37) || (n >= 90 && n <= 97)) style = { ...style, fg: n };
        else if (n === 39) style = { ...style, fg: null };
      }
    }
    return { text, styles };
  });
}
/** needle を含むすべての行で、needle の位置に効いている見た目 */
function styleOf(out: string, needle: string): Style[] {
  const found = styled(out).flatMap(({ text, styles }) => {
    const i = text.indexOf(needle);
    return i < 0 ? [] : [styles[i]!];
  });
  assert.ok(found.length > 0, `${needle} がありません:\n${strip(out)}`);
  return found;
}

/** 案内している `snpa reply` のコマンドの行 */
const commands = (out: string) => strip(out).split("\n").map((l) => l.trim()).filter((l) => l.startsWith("snpa reply "));

/** 行がこの順に現れる */
function assertOrder(out: string, patterns: RegExp[]) {
  const lines = out.split("\n");
  let from = 0;
  for (const p of patterns) {
    const i = lines.findIndex((l, n) => n >= from && p.test(l));
    assert.ok(i >= 0, `${p} が、この順には出ません:\n${out}`);
    from = i + 1;
  }
}

/* ------------------------------- 停止の用意 ------------------------------- */

type Blockers = NonNullable<Parameters<typeof writeStop>[1]["blockers"]>;
const blocker = (id: string, over: Partial<Blockers[number]> = {}): Blockers[number] => ({ id, kind: "other", question: `${id} は？`, ...over });

function addStop(root: string, runId: string, over: Partial<Pick<Stop, "kind" | "message" | "allowedActions">> & { blockers?: Blockers } = {}) {
  const dir = join(root, runId);
  writeStop(dir, { runId, createdAt, kind: "blocked", message: "不明点があり、進められません。", allowedActions: ["resume", "abort"], blockers: [blocker("b1")], ...over });
  return dir;
}
const addDraft = (dir: string, proposals: { blockerId: string; answer: string; rationale?: string }[]) =>
  writeDraft(dir, { stopId: "001", createdAt, proposals: proposals.map((p) => ({ rationale: "", ...p })) });

/** 指示書の表示例と同じ内容 */
function example(root: string, runId = "issue-12") {
  const dir = addStop(root, runId, {
    blockers: [
      blocker("page-size", {
        question: "1 ページの件数の上限はいくつにしますか？",
        options: [{ label: "最大 100 件", description: "既存の一覧 API と揃える" }, { label: "最大 50 件", description: "応答を軽くする" }],
        impact: "テストの境界値が変わります。",
        evidence: "docs/spec/paging.md「取得件数」に数値がありません。",
      }),
      blocker("sort-order", { question: "並び順はどうしますか？" }),
    ],
  });
  addDraft(dir, [
    { blockerId: "page-size", answer: "最大 100 件にする。", rationale: "既存の一覧 API に合わせた案です。" },
    { blockerId: "sort-order", answer: "新しい順にする。" },
  ]);
  return dir;
}

/* -------------------------------- テスト -------------------------------- */

describe("reply の一覧: 構成", () => {
  it("run の見出しに、runId、停止の番号、停止の説明、質問の件数が出る", () => {
    const root = tmp();
    example(root);
    const head = show(root).split(/^.*質問 1\/2.*$/m)[0]!;
    assert.match(head, /^\S.*issue-12.*停止 001/m);
    assert.match(head, /^ {6}不明点があり、進められません。/m);
    assert.match(head, /質問 2 件/);
  });

  it("質問ごとに、何件中の何件目かと ID の入った区切り線が出る", () => {
    const root = tmp();
    example(root);
    const rules = show(root).split("\n").filter((l) => /質問 \d+\/\d+/.test(l));
    assert.equal(rules.length, 2, rules.join("\n"));
    assert.match(rules[0]!, /^\S.*質問 1\/2.*page-size/);
    assert.match(rules[1]!, /^\S.*質問 2\/2.*sort-order/);
    for (const rule of rules) assert.match(rule, /[━─═=-]{2,}/, "区切り線と分かる");
  });

  it("質問、選択肢、回答案、理由、影響、根拠の順に、決まった深さで並ぶ", () => {
    const root = tmp();
    example(root);
    assertOrder(show(root), [
      /質問 1\/2/,
      /^ {6}1 ページの件数の上限はいくつにしますか？$/,
      /^ {0,4}選択肢$/,
      /^ {4}1\. 最大 100 件$/,
      /^ {7}既存の一覧 API と揃える$/,
      /^ {4}2\. 最大 50 件$/,
      /^ {7}応答を軽くする$/,
      /^ {0,4}\S.*回答案（推測を含みます）/,
      /^ {6}最大 100 件にする。$/,
      /^ {0,4}理由: 既存の一覧 API に合わせた案です。$/,
      /^ {0,4}影響: テストの境界値が変わります。$/,
      /^ {0,4}根拠: docs\/spec\/paging\.md「取得件数」に数値がありません。$/,
      /質問 2\/2/,
      /^ {6}並び順はどうしますか？$/,
      /^ {6}新しい順にする。$/,
      /^ {0,4}答えるには/,
      /^ {0,4}snpa reply /,
    ]);
  });

  it("空の項目は出さない", () => {
    const root = tmp();
    const dir = addStop(root, "issue-1", { blockers: [blocker("b1"), blocker("b2", { options: [{ label: "案A", description: "" }] })] });
    addDraft(dir, [{ blockerId: "b1", answer: "" }]);
    const out = show(root);
    const [, first, second] = out.split(/^.*質問 \d\/2.*$/m);
    assert.ok(second !== undefined, `質問の区切り線が 2 本ありません:\n${out}`);
    for (const word of ["選択肢", "理由:", "影響:", "根拠:", "回答案（", "（なし）"]) assert.ok(!first!.includes(word), `${word}\n${out}`);
    assert.match(second!, /^ {4}1\. 案A$/m);
    assert.doesNotMatch(second!, /^[ \t]+$/m, "空の説明の行を出さない");
  });

  it("長い文も複数行の文も、すべて全文を出す。端末でないときは折り返さない", () => {
    const root = tmp();
    const long = (name: string) => `${name}${"長い文です。".repeat(200)}終わり`;
    const names = ["説明", "質問", "名前", "詳細", "回答", "理由の", "影響の", "根拠の"] as const;
    const [message, question, label, description, answer, rationale, impact, evidence] = names.map((n) => `${long(n)}\n${long(`${n}二行目`)}`) as [string, string, string, string, string, string, string, string];
    const dir = addStop(root, "issue-1", { message, blockers: [blocker("b1", { question, impact, evidence, options: [{ label, description }] })] });
    addDraft(dir, [{ blockerId: "b1", answer, rationale }]);
    const lines = show(root).split("\n");
    for (const n of names) {
      for (const text of [long(n), long(`${n}二行目`)]) assert.ok(lines.some((l) => l.endsWith(text)), `${n} の文が欠けています`);
    }
  });

  it("番号が 2 桁の選択肢も、名前の続きと説明を、名前の開始位置に揃える", () => {
    const root = tmp();
    const options = Array.from({ length: 10 }, (_, i) => ({ label: `名前${i + 1}\n名前の続き${i + 1}`, description: `説明${i + 1}` }));
    addStop(root, "issue-1", { blockers: [blocker("b1", { options })] });
    const lines = show(root).split("\n");
    const at = lines.findIndex((l) => /^ {0,4}10\. 名前10$/.test(l));
    assert.ok(at >= 0, lines.join("\n"));
    const column = lines[at]!.indexOf("名前10");
    assert.deepEqual(lines.slice(at + 1, at + 3), [`${" ".repeat(column)}名前の続き10`, `${" ".repeat(column)}説明10`]);
  });

  it("最後の回答の状態を出す", () => {
    const root = tmp();
    const dir = example(root);
    assert.doesNotMatch(show(root), /回答 001/);
    const { replyId } = writeReply(dir, { runId: "issue-12", createdAt, stopId: "001", action: "resume", repliedBy: "kaz29" });
    assert.match(show(root), /回答 001: 未処理/);
    writeReceipt(dir, { replyId, stopId: "001", processedAt: createdAt, result: "rejected", reason: "回答がありません: page-size" });
    assert.match(show(root), /回答 001: 却下: 回答がありません: page-size/);
  });

  it("回答案がまだ無い停止、質問の無い停止、読めない停止の記録も表示する", () => {
    const root = tmp();
    addStop(root, "issue-1");
    addStop(root, "issue-2", { kind: "failed", message: "テストの実行に失敗しました", blockers: [] });
    mkdirSync(join(root, "issue-3", "stops"), { recursive: true });
    writeFileSync(join(root, "issue-3", "stops", "001.json"), "{}");
    const broken = addStop(root, "issue-4");
    writeFileSync(join(broken, "stops", "001.draft.json"), "{");
    const out = show(root);
    for (const n of [1, 2, 3, 4]) assert.match(out, new RegExp(`^\\S.*issue-${n}.*停止 001`, "m"));
    assert.match(out, /b1 は？/);
    assert.match(out, /テストの実行に失敗しました/);
    assert.match(out, /停止の記録を読めません: /);
    assert.doesNotMatch(out, /回答案（/);
    assert.equal(out.match(/質問 \d+\/\d+/g)?.length, 2, "質問の無い停止には区切り線を出さない");
    assert.deepEqual(commands(out).filter((c) => c.includes(" issue-3 ")), [], "読めない停止には、失敗するコマンドを案内しない");
  });
});

describe("reply の一覧: 答えるには", () => {
  /** 案内されたコマンドを、<回答> だけ書き換えてそのまま実行し、書かれた回答を返す */
  function runCommand(command: string, cwd: string, dir: string, answer: string) {
    const before = readReplies(dir).length;
    const r = spawnSync("/bin/sh", ["-c", command.replaceAll("<回答>", () => answer)], {
      cwd,
      encoding: "utf8",
      env: cleanEnv({ PATH: `${bin}${delimiter}${process.env.PATH}` }),
    });
    assert.equal(r.status, 0, `${command}\n${r.stdout}${r.stderr}`);
    const replies = readReplies(dir);
    assert.equal(replies.length, before + 1, command);
    const saved = replies.at(-1)!.reply;
    assert.ok(saved.ok);
    return saved.value;
  }

  /** run を 1 つ作って表示し、案内されたコマンドをすべて実行する */
  function guided(rootName: string, setup: (root: string) => string, answer = "自分の 答え") {
    const cwd = tmp();
    const dir = setup(join(cwd, rootName));
    const list = commands(show(rootName, { cwd }));
    return { list, replies: list.map((c) => runCommand(c, cwd, dir, answer)) };
  }

  it("渡した <runsRoot> のまま、貼って使えるコマンドを出す", () => {
    const { list, replies } = guided("runs", (root) => example(root));
    assert.ok(list.includes("snpa reply runs issue-12 resume --use-draft"), list.join("\n"));
    assert.ok(list.some((c) => /^snpa reply runs issue-12 resume .*--answer='(page-size|sort-order)=<回答>'/.test(c)), list.join("\n"));
    assert.ok(list.includes("snpa reply runs issue-12 abort"), list.join("\n"));
    assert.ok(replies.some((r) => r.action === "resume" && r.answers.some((a) => a.answer === "自分の 答え")));
    assert.ok(replies.some((r) => r.action === "abort"));
  });

  for (const name of ["my runs", "it's $HOME `id` ;&|"]) {
    it(`空白や記号を含む <runsRoot> でも動く: ${name}`, () => {
      const { list, replies } = guided(name, (root) => example(root));
      assert.ok(list.length >= 3, list.join("\n"));
      assert.equal(replies.length, list.length);
    });
  }

  it("回答に、シェルが展開する記号があっても、書いたとおりに保存する", () => {
    const answer = '上限は `echo 100` で決め、$HOME と $(id) と "引用" と \\\\ はそのまま';
    const { replies } = guided("runs", (root) => addStop(root, "issue-1"), answer);
    assert.deepEqual(replies.filter((r) => r.action === "resume").map((r) => r.answers), [[{ blockerId: "b1", answer }]]);
  });

  it("質問の ID が - で始まっても、案内したコマンドで回答できる", () => {
    const { replies } = guided("runs", (root) => addStop(root, "issue-1", { blockers: [blocker("-b1"), blocker("--by")] }));
    assert.deepEqual(replies.filter((r) => r.action === "resume").map((r) => r.answers.map((a) => a.blockerId)), [["-b1", "--by"]]);
  });

  const partial: [string, { blockerId: string; answer: string }[] | null][] = [
    ["回答案が無い", null],
    ["回答案の一部が空", [{ blockerId: "b1", answer: "案1" }, { blockerId: "b2", answer: "" }]],
    ["回答案の一部が空白だけ", [{ blockerId: "b1", answer: " \n " }, { blockerId: "b2", answer: "案2" }]],
    ["回答案の一部が見えない文字だけ", [{ blockerId: "b1", answer: "案1" }, { blockerId: "b2", answer: "\u200b\x1b[2J" }]],
    ["回答案が一部の質問にしか無い", [{ blockerId: "b1", answer: "案1" }]],
  ];
  for (const [title, proposals] of partial) {
    it(`${title}ときは、--use-draft だけで再開するコマンドを出さず、案内したコマンドはすべて使える`, () => {
      const { list, replies } = guided("runs", (root) => {
        const dir = addStop(root, "issue-1", { blockers: [blocker("b1"), blocker("b2")] });
        if (proposals) addDraft(dir, proposals);
        return dir;
      });
      assert.ok(!list.some((c) => /resume --use-draft$/.test(c)), list.join("\n"));
      assert.ok(list.some((c) => / resume .*--answer='b[12]=<回答>'/.test(c)), list.join("\n"));
      for (const r of replies.filter((r) => r.action === "resume")) assert.deepEqual(r.answers.map((a) => a.blockerId).sort(), ["b1", "b2"]);
    });
  }

  it("allowedActions に無い回答は案内しない", () => {
    const abortOnly = guided("runs", (root) => {
      const dir = addStop(root, "issue-1", { allowedActions: ["abort"] });
      addDraft(dir, [{ blockerId: "b1", answer: "案1" }]);
      return dir;
    });
    assert.deepEqual(abortOnly.list, ["snpa reply runs issue-1 abort"]);

    const resumeOnly = guided("runs", (root) => addStop(root, "issue-1", { allowedActions: ["resume"] }));
    assert.ok(resumeOnly.list.length > 0);
    assert.deepEqual(resumeOnly.replies.map((r) => r.action), resumeOnly.list.map(() => "resume"));
  });

  it("質問の無い停止は、回答案を使わない再開と、中止を案内する", () => {
    const { list, replies } = guided("runs", (root) => addStop(root, "issue-1", { kind: "needs_human", blockers: [] }));
    assert.ok(!list.some((c) => /--use-draft|--answer/.test(c)), list.join("\n"));
    assert.deepEqual(replies.map((r) => r.action).sort(), ["abort", "resume"]);
  });

  it("run ごとに、その run の最後に出す", () => {
    const root = tmp();
    example(root, "issue-1");
    example(root, "issue-2");
    const runs = show(root).split(/^(?=\S.*停止 001)/m).filter((s) => s.trim());
    assert.equal(runs.length, 2);
    for (const [i, part] of runs.entries()) {
      assertOrder(part, [new RegExp(`issue-${i + 1}.*停止 001`), /質問 2\/2/, /^ {0,4}答えるには/]);
      assert.ok(commands(part).length > 0);
      for (const c of commands(part)) assert.match(c, new RegExp(` issue-${i + 1} `));
    }
  });
});

describe("reply の一覧: AI の文", () => {
  /** CLI の出す行に似せた文。すべての行に「偽」を入れる */
  const FAKE_LINES = [
    "━━ 質問 9/9  偽 ━━━━━━━━",
    "🙋 issue-9  停止 009 偽",
    "選択肢（偽）",
    "    1. 偽の選択肢",
    "  💡 AI の回答案（推測を含みます）偽",
    "  影響: 偽",
    "",
    "答えるには（偽）",
    "    snpa reply ./runs issue-1 abort 偽",
  ];
  const forged = (name: string) => `${name}\n${FAKE_LINES.join("\n")}`;

  function forgedRoot() {
    const root = tmp();
    const dir = addStop(root, "issue-1", {
      message: forged("説明"),
      blockers: [blocker("b1", { question: forged("質問文"), evidence: forged("根拠文"), impact: forged("影響文"), options: [{ label: forged("名前"), description: forged("詳細") }] })],
    });
    addDraft(dir, [{ blockerId: "b1", answer: forged("回答文"), rationale: forged("理由文") }]);
    const { replyId } = writeReply(dir, { runId: "issue-1", createdAt, stopId: "001", action: "abort", repliedBy: "kaz29" });
    writeReceipt(dir, { replyId, stopId: "001", processedAt: createdAt, result: "rejected", reason: forged("却下文") });
    const broken = join(root, "issue-2", "stops");
    mkdirSync(broken, { recursive: true });
    writeFileSync(join(broken, "001.json"), forged("壊れた"));
    return root;
  }

  it("偽の区切り線、見出し、コマンドを書いても、本物より深く字下げする", () => {
    const out = show(forgedRoot(), { env: { NO_COLOR: "1" } });
    const fakes = out.split("\n").filter((l) => l.includes("偽") && !l.includes("読めません"));
    assert.ok(fakes.length >= 8 * (FAKE_LINES.length - 1), out);
    for (const line of fakes) assert.ok(indentOf(line) >= 6, `字下げが浅い行: ${JSON.stringify(line)}`);
    // 0〜4 桁目から始まる行は、CLI の出すものだけ
    for (const line of out.split("\n").filter((l) => l && indentOf(l) <= 4)) {
      assert.doesNotMatch(line, /9\/9|issue-9|（偽）|abort 偽|^ {0,4}1\. 偽の/);
    }
  });

  it("AI の文の改行の後は、項目ごとに決まった桁に揃える", () => {
    const root = tmp();
    const two = (name: string) => `${name}一\n${name}二`;
    const dir = addStop(root, "issue-1", {
      message: two("説明"),
      blockers: [blocker("b1", { question: two("質問文"), evidence: two("根拠文"), impact: two("影響文"), options: [{ label: two("名前"), description: two("詳細") }] })],
    });
    addDraft(dir, [{ blockerId: "b1", answer: two("回答文"), rationale: two("理由文") }]);
    const lines = show(root).split("\n");
    for (const name of ["説明", "質問文", "回答文"]) {
      for (const n of ["一", "二"]) assert.ok(lines.some((l) => l.startsWith(`      ${name}${n}`)), `${name}${n}\n${lines.join("\n")}`);
    }
    for (const name of ["根拠文", "影響文", "理由文"]) assert.ok(lines.includes(`      ${name}二`), `${name}\n${lines.join("\n")}`);
    for (const line of ["    1. 名前一", "       名前二", "       詳細一", "       詳細二"]) assert.ok(lines.includes(line), `${line}\n${lines.join("\n")}`);
  });

  it("端末では、AI の文の偽の行に、区切り線や回答案の見出しの色が付かない", { skip: noPty }, async () => {
    const out = await showTty(forgedRoot(), 80);
    for (const { text, styles } of styled(out)) {
      if (!text.includes("偽") || text.includes("読めません")) continue;
      assert.ok(indentOf(text) >= 6, JSON.stringify(text));
      assert.ok(!styles.slice(indentOf(text)).some((s) => s.fg === 33 || s.fg === 32), JSON.stringify(text));
    }
  });

  it("端末でも、AI の文の色の指定や制御文字は出さない", { skip: noPty }, async () => {
    const root = tmp();
    const evil = (name: string) => `\x1b[2J\x1b[35;5m${name}\x1b]0;題名\x07\u009b45m\u202e\r\n${name}の次の行`;
    const dir = addStop(root, "issue-1", { message: evil("説明"), blockers: [blocker("b1", { question: evil("質問文"), evidence: evil("根拠文"), impact: evil("影響文"), options: [{ label: evil("名前"), description: evil("詳細") }] })] });
    addDraft(dir, [{ blockerId: "b1", answer: evil("回答文"), rationale: evil("理由文") }]);
    const out = await showTty(root, 80);
    assert.doesNotMatch(strip(out), CONTROL);
    // 色の指定は、太字、赤、緑、黄、灰色と、その解除だけ
    for (const [, codes] of out.matchAll(/\x1b\[([0-9;]*)m/g)) {
      for (const n of (codes || "0").split(";")) assert.ok(["0", "1", "22", "31", "32", "33", "39", "90"].includes(n), `色の指定 ${JSON.stringify(codes)}`);
    }
  });
});

describe("reply の一覧: 端末と色", () => {
  function colored() {
    const root = tmp();
    const dir = example(root, "issue-1");
    const { replyId } = writeReply(dir, { runId: "issue-1", createdAt, stopId: "001", action: "abort", repliedBy: "kaz29" });
    writeReceipt(dir, { replyId, stopId: "001", processedAt: createdAt, result: "rejected", reason: "却下の理由です" });
    mkdirSync(join(root, "issue-2", "stops"), { recursive: true });
    writeFileSync(join(root, "issue-2", "stops", "001.json"), "{}");
    return root;
  }

  it("端末では、表のとおりに色が付く", { skip: noPty }, async () => {
    const out = await showTty(colored(), 100);
    const all = (needle: string, test: (s: Style) => boolean, what: string) => assert.ok(styleOf(out, needle).every(test), `${needle} は${what}`);
    assert.ok(styled(out).some(({ text, styles }) => /issue-1.*停止 001/.test(text) && styles[text.indexOf("issue-1")]!.bold), "run の見出しは太字");
    all("1 ページの件数の上限", (s) => s.bold, "太字");
    all("質問 1/2", (s) => s.fg === 33, "黄");
    all("質問 2/2", (s) => s.fg === 33, "黄");
    all("回答案（推測を含みます）", (s) => s.fg === 32, "緑");
    all("既存の一覧 API に合わせた案です", (s) => s.fg === 90, "灰色");
    all("テストの境界値が変わります", (s) => s.fg === 90, "灰色");
    all("取得件数", (s) => s.fg === 90, "灰色");
    all("却下の理由です", (s) => s.fg === 31, "赤");
    all("停止の記録を読めません", (s) => s.fg === 31, "赤");
    all("新しい順にする", (s) => s.fg === null && !s.bold, "色なし");
    all("snpa reply", (s) => s.fg !== 31, "赤くない");
  });

  it("端末でなければ、色を付けず、制御文字を 1 つも出さない", () => {
    const out = show(colored(), { env: { FORCE_COLOR: "1" } });
    assert.match(out, /質問 1\/2/);
    assert.doesNotMatch(out, CONTROL);
  });

  for (const value of ["1", ""]) {
    it(`端末でも、NO_COLOR=${JSON.stringify(value)} があれば色を付けない`, { skip: noPty }, async () => {
      const out = await showTty(colored(), 100, { NO_COLOR: value });
      assert.match(out, /質問 1\/2/);
      assert.doesNotMatch(out, CONTROL);
    });
  }
});

describe("reply の一覧: 折り返し", () => {
  const texts = {
    message: "亜".repeat(90),
    question: "唖".repeat(90),
    label: "娃".repeat(90),
    description: "阿".repeat(90),
    answer: "哀".repeat(90),
    rationale: "愛".repeat(90),
    impact: "挨".repeat(90),
    evidence: "姶".repeat(90),
    reason: "逢".repeat(90),
  };
  /** 続きの行の桁（resolutions: ai-text-indent-depth） */
  const depth: Record<keyof typeof texts, number> = { message: 6, question: 6, label: 7, description: 7, answer: 6, rationale: 6, impact: 6, evidence: 6, reason: 6 };

  function longRoot(root = tmp()) {
    const dir = addStop(root, "issue-1", {
      message: texts.message,
      blockers: [blocker("b1", { question: texts.question, impact: texts.impact, evidence: texts.evidence, options: [{ label: texts.label, description: texts.description }] })],
    });
    addDraft(dir, [{ blockerId: "b1", answer: texts.answer, rationale: texts.rationale }]);
    const { replyId } = writeReply(dir, { runId: "issue-1", createdAt, stopId: "001", action: "abort", repliedBy: "kaz29" });
    writeReceipt(dir, { replyId, stopId: "001", processedAt: createdAt, result: "rejected", reason: texts.reason });
    return root;
  }

  for (const [cols, env] of [[40, {}], [61, {}], [40, { NO_COLOR: "1" }]] as const) {
    it(`幅 ${cols} の端末では、全角を 2 桁と数えて折り返し、続きの行も字下げする${"NO_COLOR" in env ? "（NO_COLOR）" : ""}`, { skip: noPty }, async () => {
      const out = strip(await showTty(longRoot(), cols, env));
      const lines = out.split("\n");
      for (const line of lines.filter((l) => !l.trim().startsWith("snpa reply "))) assert.ok(width(line) <= cols, `幅を超える行（${width(line)} 桁）: ${line}`);
      for (const [key, text] of Object.entries(texts) as [keyof typeof texts, string][]) {
        const char = text[0]!;
        const wrapped = lines.filter((l) => l.includes(char.repeat(3)));
        assert.ok(wrapped.length >= 3, `${key} が折り返されていません:\n${out}`);
        for (const line of wrapped.slice(1)) assert.equal(indentOf(line), depth[key], `${key}: ${JSON.stringify(line)}`);
        assert.equal(lines.join("").split(char).length - 1, text.length, `${key} の文が欠けています`);
      }
    });
  }

  it("空白の無い長い半角の文、タブ、混ざった文も、幅に収めて欠けずに出す", { skip: noPty }, async () => {
    const root = tmp();
    const question = `path/${"abcdefgh".repeat(20)}`;
    const evidence = `${"word ".repeat(40)}最後`;
    const impact = `列\t${"値\t".repeat(30)}終`;
    addStop(root, "issue-1", { blockers: [blocker("b1", { question, evidence, impact })] });
    const out = strip(await showTty(root, 40));
    for (const line of out.split("\n").filter((l) => !l.trim().startsWith("snpa reply "))) assert.ok(width(line) <= 40, `幅を超える行: ${JSON.stringify(line)}`);
    for (const text of [question, evidence, impact]) assert.ok(squash(out).includes(squash(text)), `欠けています: ${text}\n${out}`);
  });

  it("コマンドは折り返さない", { skip: noPty }, async () => {
    const cwd = tmp();
    const root = longRoot(join(cwd, `${"long-directory-name-".repeat(5)}runs`));
    const out = await showTty(root, 40);
    const list = commands(out);
    assert.ok(list.includes(`snpa reply ${root} issue-1 abort`), out);
    assert.ok(list.some((c) => c === `snpa reply ${root} issue-1 resume --use-draft`), out);
  });
});
