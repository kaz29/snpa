## 背景
PR #288（#174）をマージするときに見つかり、対象外として残したもの。どれも小さいので、1 つの PR でまとめて直す。

## 動作

### 1. 「作業ブランチ」の英語を working branch に揃える
`docs/i18n.md` の対訳表、`README.en.md`、`packages/sandbox` は working branch だが、`packages/orchestrator/src/orchestrator/orchestrator.ts` の英語の文 6 か所は work branch のまま（`git grep -n 'work branch' -- packages` で見つかる）。working branch に直す。日本語の文は変えない。

### 2. `packages/` に、パッケージでないディレクトリがあっても、テストが通るようにする
`packages/common/test/i18n-docs.test.ts` は、`packages/` の下をすべてパッケージとみなして `package.json` を読む。手元に `packages/.claude`（中身は空の `.cc-writes` だけ。Claude Code が作ったとみられる）があると、`ENOENT` で失敗する。`package.json` があるディレクトリだけを対象にする。

### 3. macOS の既定の一時ディレクトリでも、テストが通るようにする
`packages/orchestrator/test/start-view.e2e.test.ts` の「端末の停止には、設定の runsRoot を使った回答のコマンドを出す。…」は、macOS の既定の `TMPDIR`（`/var/folders/...`）で失敗する。表示は実パス（`/private/var/...`）なのに、期待する値が `/var/...` のままのため。`projects.test.ts` などと同じく、`realpathSync` を通した値と比べる。

## 受け入れ条件
- [ ] `packages/` の英語の文に work branch が残っていない
- [ ] `packages/.claude` のような `package.json` の無いディレクトリがあっても、`i18n-docs.test.ts` が通る。本物のパッケージの script に `SNPA_LANG=ja` が無ければ、今と同じく失敗する
- [ ] `TMPDIR` がシンボリックリンクを含むパスでも、`start-view.e2e.test.ts` が通る
- [ ] 日本語の表示は変わらない

## 確かめたこと
- 2 は、`packages/.claude` の無いコピーでは通る
- 3 は、`TMPDIR` に実パスを渡すと通る
- どちらも、CI（Linux）では起きていない

関連: #166
