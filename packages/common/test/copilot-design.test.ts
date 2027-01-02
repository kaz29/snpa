import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// Copilot CLI の設計文書（issue #77）。本文は、確かめた結果や承認で変わるので、内容は調べない。
const DOCS = resolve(dirname(fileURLToPath(import.meta.url)), '../../../docs');
const DESIGN = join(DOCS, 'copilot-cli.md');

test('Copilot CLI の設計文書が docs/ にあり、設計書の一覧から辿れる', () => {
  assert.ok(existsSync(DESIGN), 'docs/copilot-cli.md が要る');
  const index = readFileSync(join(DOCS, 'README.md'), 'utf8');
  assert.ok(index.includes(`](${relative(DOCS, DESIGN)})`), 'docs/README.md の表に載せる');
});

test('Copilot CLI の設計文書の相対リンクは、存在するファイルを指す', () => {
  // コードブロックの中は、ほかのファイルに当てる差分の例なので、リンクの基準の場所が違う。
  const text = readFileSync(DESIGN, 'utf8').replace(/^```[^\n]*\n[\s\S]*?^```[^\n]*$/gm, '');
  const broken = [...text.matchAll(/\]\(([^)\s#]+)(#[^)\s]*)?\)/g)]
    .map((m) => m[1]!)
    .filter((target) => !/^[a-z]+:/i.test(target))
    .filter((target) => !existsSync(resolve(dirname(DESIGN), target)));
  assert.deepEqual(broken, []);
});
