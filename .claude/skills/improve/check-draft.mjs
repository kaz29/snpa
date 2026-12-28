// 改善の案に、案件の情報が混ざっていないかを、run の記録と突き合わせて調べる。
//   node .claude/skills/improve/check-draft.mjs <runsRoot> <案のファイル>
// 終了コード: 0 = 見つからない、1 = 見つかった、2 = 点検できない。
// 言い換えた文や、案件から推測できる説明は見つけられない。最後は人が全文を読む。
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "../../..");
const OWN = { owner: "kaz29", repo: "snpa" };
/** これだけ続けて同じなら、写したとみなす。英数字だけの並びは、決まった言い回しやコマンドで一致しやすいので長くする */
const SAME = { japanese: 14, ascii: 30 };

const stop = (message) => {
  console.error(message);
  process.exit(2);
};
const read = (path) => readFileSync(path, "utf8");
const lsFiles = (dir) => execFileSync("git", ["-C", dir, "ls-files", "-z"], { encoding: "utf8", maxBuffer: 1 << 28 }).split("\0").filter(Boolean);
/** 改行、空白、強調の有無で見逃さないようにそろえる */
const squash = (text) => text.replace(/[\s`*]/g, "").toLowerCase();
const strings = (v) => (typeof v === "string" ? [v] : v && typeof v === "object" ? Object.values(v).flatMap(strings) : []);

const [runsRoot, draftPath, ...extra] = process.argv.slice(2);
if (!runsRoot || !draftPath || extra.length) stop("usage: check-draft.mjs <runsRoot> <案のファイル>");

const names = new Map(); // 名前（小文字） → 何の名前か
const texts = [];

function readRun(dir, ownFiles) {
  const request = JSON.parse(read(join(dir, "out", "request.json")));
  const { owner, repo } = request.github ?? {};
  if (owner === OWN.owner && repo === OWN.repo) return; // 公開済み
  const work = join(dir, "work");
  const add = (name, what) => name && names.set(name.toLowerCase(), what);
  if (owner !== OWN.owner) add(owner, "リポジトリの所有者");
  add(repo, "リポジトリ");
  if (!existsSync(join(ROOT, "stacks", request.stack))) add(request.stack, "スタック");
  add(request.issue?.title, "issue の題名");
  for (const path of [request.specPath, ...(existsSync(work) ? lsFiles(work) : [])]) {
    const name = basename(path);
    if (name.length >= 6 && !ownFiles.has(name)) add(name, "ファイル");
  }
  const spec = join(work, request.specPath);
  if (existsSync(spec)) texts.push(read(spec));
  texts.push(...strings(request));
  for (const sub of ["stops", "replies", "out"]) {
    const d = join(dir, sub);
    for (const f of existsSync(d) ? readdirSync(d) : []) {
      if (f.endsWith(".json")) texts.push(...strings(JSON.parse(read(join(d, f)))));
      if (f.endsWith(".jsonl")) for (const line of read(join(d, f)).split("\n").filter(Boolean)) texts.push(...strings(JSON.parse(line)));
    }
  }
}

let draft, own, runs;
try {
  draft = read(draftPath);
  const files = lsFiles(ROOT);
  // テストには、案件を模した文があるので含めない
  own = squash(files.filter((f) => /\.(ts|mjs|md|yaml|json)$/.test(f) && !f.includes("/test/") && existsSync(join(ROOT, f))).map((f) => read(join(ROOT, f))).join("\0"));
  const ownFiles = new Set(files.map((f) => basename(f)));
  runs = readdirSync(runsRoot).filter((n) => existsSync(join(runsRoot, n, "out", "request.json")));
  if (!runs.length) stop(`run の記録がありません: ${runsRoot}`);
  for (const n of runs) readRun(join(runsRoot, n), ownFiles);
} catch (e) {
  stop(`記録を読めないので、点検できません: ${e.message}`);
}

const found = new Set();
const lines = draft.split("\n");
const word = (name) => new RegExp(`(?<![a-z0-9])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![a-z0-9])`);
const patterns = [...[...names].map(([name, what]) => [word(name), `${what}の名前: ${name}`]),
  [/\/(users|home)\/[^\s/]+/, "手元のパス"],
  [/[a-z0-9._%+-]+@[a-z0-9-]+\.[a-z0-9.-]+/, "メールアドレス"],
  [/github\.com\/(?!kaz29\/snpa(?![a-z0-9._-]))[^\s)]+/, "snpa 以外の GitHub の URL"],
];
lines.forEach((line, i) => {
  for (const [re, what] of patterns) if (re.test(line.toLowerCase())) found.add(`${i + 1} 行目: ${what}`);
});

const record = squash(texts.join("\0"));
const chars = lines.flatMap((line, i) => [...squash(line)].map((c) => [c, i + 1]));
for (let i = 0; i < chars.length; ) {
  const take = (n) => chars.slice(i, i + n).map(([c]) => c).join("");
  const copied = (n) => i + n <= chars.length && record.includes(take(n)) && !own.includes(take(n));
  let n = /[^\x00-\x7f]/.test(take(SAME.japanese)) ? SAME.japanese : SAME.ascii;
  if (!copied(n)) {
    i++;
    continue;
  }
  while (copied(n + 1)) n++;
  found.add(`${chars[i][1]} 行目: 記録と同じ文: ${take(n)}`);
  i += n;
}

if (found.size) {
  console.log([...found].join("\n"));
  process.exit(1);
}
const skipped = readdirSync(runsRoot).filter((n) => /^issue-\d+$/.test(n)).length - runs.length;
console.log(`run ${runs.length} 件の記録${skipped > 0 ? `（着手の前に止まった ${skipped} 件は除く）` : ""}と突き合わせ、案件の情報は見つかりませんでした。言い換えは見つけられないので、全文を人が確認してください`);
