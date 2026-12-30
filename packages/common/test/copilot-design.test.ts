import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// 設計文書（issue #77）が、指示書の求める内容を備えているかを確かめる。
// 文書の名前は決めず、docs/ 直下で、題（#）に Copilot を含むものを設計文書とする。
const DOCS = resolve(dirname(fileURLToPath(import.meta.url)), '../../../docs');

interface Heading {
  level: number;
  title: string;
  line: number;
}

/** コードブロックの中の # は、見出しに数えない */
function headings(lines: string[]): Heading[] {
  const found: Heading[] = [];
  let fenced = false;
  lines.forEach((text, line) => {
    if (/^\s*(```|~~~)/.test(text)) fenced = !fenced;
    const match = fenced ? null : /^(#{1,6})\s+(.*)$/.exec(text);
    if (match) found.push({ level: match[1]!.length, title: match[2]!.trim(), line });
  });
  return found;
}

function candidates(): string[] {
  return readdirSync(DOCS)
    .filter((name) => name.endsWith('.md'))
    .filter((name) => {
      const h1 = headings(readFileSync(join(DOCS, name), 'utf8').split('\n')).find((h) => h.level === 1);
      return h1 !== undefined && /copilot/i.test(h1.title);
    });
}

function design(): { path: string; text: string } {
  const found = candidates();
  assert.equal(found.length, 1, `docs/ 直下に、題に Copilot を含む設計文書が 1 つ要る（見つかったもの: ${found.join(', ') || 'なし'}）`);
  const path = join(DOCS, found[0]!);
  return { path, text: readFileSync(path, 'utf8') };
}

/** 見出しが pattern に合う節（下の階層の節を含む）の本文。複数あればつなげる */
function section(pattern: RegExp): string {
  const lines = design().text.split('\n');
  const all = headings(lines);
  const bodies = all
    .map((h, i) => {
      if (h.level === 1 || !pattern.test(h.title)) return undefined;
      const next = all.slice(i + 1).find((other) => other.level <= h.level);
      return lines.slice(h.line + 1, next?.line ?? lines.length).join('\n');
    })
    .filter((body) => body !== undefined);
  assert.ok(bodies.length > 0, `見出しが ${pattern} に合う節が要る`);
  const body = bodies.join('\n');
  assert.notEqual(body.trim(), '', `${pattern} の節に本文が要る`);
  return body;
}

function assertMentions(text: string, expected: Array<string | RegExp>): void {
  const missing = expected.filter((e) => (typeof e === 'string' ? !text.includes(e) : !e.test(text)));
  assert.deepEqual(missing.map(String), [], '書かれていない内容がある');
}

test('Copilot CLI の設計文書が docs/ にあり、設計書の一覧から辿れる', () => {
  const { path } = design();
  const index = readFileSync(join(DOCS, 'README.md'), 'utf8');
  assert.ok(index.includes(`](${relative(DOCS, path)})`), 'docs/README.md の表に載せる');
});

test('設計文書に図（mermaid）がある', () => {
  assert.match(design().text, /^\s*```mermaid$/m);
});

test('設計文書の相対リンクは、存在するファイルを指す', () => {
  const { path, text } = design();
  const broken = [...text.matchAll(/\]\(([^)\s#]+)(#[^)\s]*)?\)/g)]
    .map((m) => m[1]!)
    .filter((target) => !/^[a-z]+:/i.test(target))
    .filter((target) => !existsSync(resolve(dirname(path), target)));
  assert.deepEqual(broken, []);
});

test('設計文書に、CLI の選び方（stack.yaml で run 全体に 1 つ、省略時は Claude）がある', () => {
  assertMentions(design().text, ['stack.yaml', 'doctor', /省略.{0,20}Claude/]);
});

test('設計文書に、認証の方法と、認証の誤りで止める条件がある', () => {
  assertMentions(design().text, [
    'fine-grained',
    'Copilot Requests',
    'COPILOT_GITHUB_TOKEN',
    'GITHUB_TOKEN',
    'ghp_',
    '期限切れ',
    '権限',
  ]);
});

test('設計文書に、PAT が漏れたときの失効の手順と、期限を制限しないリスクがある', () => {
  assertMentions(design().text, ['失効', '手順', '期限', '利用枠']);
});

test('設計文書に、PAT をログ・記録・エラーの文・PR に出さない方法とテストがある', () => {
  assertMentions(design().text, ['ログ', '記録', 'エラー', 'PR', 'redact', 'テスト']);
});

test('設計文書の「残るリスク」に、api.github.com を許可するとコードを持ち出せる経路ができることがある', () => {
  assertMentions(section(/残るリスク/), ['api.github.com', '攻撃者', 'トークン']);
});

test('設計文書に、読むだけのフェーズの制限と、リポジトリの設定を読ませない方法がある', () => {
  assertMentions(design().text, [
    '仕様分析',
    'レビュー',
    'ファイルの変更',
    'コマンドの実行',
    '作業ディレクトリの外',
    'AGENTS.md',
    'hooks',
    'MCP',
    /版.{0,20}固定|固定.{0,20}版/,
  ]);
});

test('設計文書に、出力の形を指定できない場合の、結果の検証とやり直しがある', () => {
  assertMentions(design().text, ['検証', 'やり直']);
});

test('設計文書に、CLI ごとに分ける部分がある', () => {
  assertMentions(design().text, [
    'claude.ts',
    'proxy.ts',
    'proxy-server.mjs',
    'auth.ts',
    'doctor.ts',
    'prepare.ts',
    'image.ts',
    'stack.ts',
  ]);
});

test('設計文書に、後に続く実装の issue の案と順番がある', () => {
  // 順番が分かるように、番号付きの一覧か、表か、図で示す
  assert.match(section(/実装の分け方/), /^\s*(\d+\.|\|)\s*\S|```mermaid/m);
});

test('設計文書に、ほかの案と、それを選ばない理由がある', () => {
  assertMentions(design().text, [
    '理由',
    /選ばな|選ばず|見送|採らな|採用しな/,
    'installation access token',
    'BYOK',
    'ghu_',
    'gho_',
    'TLS',
  ]);
});

test('設計文書は、確かめたことと、確かめていないことを分けて書いている', () => {
  section(/確かめたこと|確認した(こと|内容)/);
  section(/確かめていない|未確認/);
  assert.match(design().text, /未確認/);
});

test('設計文書に、実装の前に人が本物の PAT と CLI で確かめる手順がある', () => {
  assertMentions(section(/確かめる手順|確認の手順/), [
    'Copilot Requests',
    '組織',
    'COPILOT_API_URL',
    'GITHUB_COPILOT_API_TOKEN',
    '宛先',
    '読むだけ',
    '設定',
  ]);
});

test('設計文書に、PAT をコンテナに入れずに済む方法と、済まない場合に D25 に例外を作る案がある', () => {
  assertMentions(design().text, ['中継', 'COPILOT_API_URL', '例外']);
});

test('設計文書の中に、D25 の書き直し案がある', () => {
  assertMentions(section(/D25/), ['Copilot', '認証', '例外']);
});

test('設計文書の中に、AGENTS.md「安全」の書き直し案がある', () => {
  assertMentions(section(/AGENTS\.md.*安全/), ['Copilot', '認証', '中継']);
});
