## 背景
`snpa start` は、run の開始や停止、エラーなど、何かが起きたときだけログを出す。着手できる issue が無いと、起動しても何も表示されず、待機しているのか、動いていないのかを見分けられない。

## 動作
`snpa start` は、常駐を始めるときに、issue を待ち始めたことを示す info のログを 1 行だけ出す。形はほかのログと同じ、1 行の JSON にする。

```json
{"ts":"...","level":"info","message":"started; waiting for issues","repo":"your-org/your-repo","label":"ai:ready","runsRoot":"/path/to/runs"}
```

- `repo` は `<owner>/<name>`、`label` は設定の `labels.ready`、`runsRoot` は絶対パス
- 前回の run の引き継ぎ（`recover()`）が済んだ後、最初に issue を確認する前に出す

## 守ること
- 確認のたびには出さない。今あるログの内容と形は変えない
- 認証情報を出さない。`cloneUrl` や `proposer.command` など、上に挙げていない設定の値も出さない
- 起動せずに終わるとき（`--check`、設定の誤り、`GITHUB_TOKEN` が無いなど）は出さない

## 受け入れ条件
- [ ] 着手できる issue が無くても、起動すると上のログが 1 行出る
- [ ] issue の確認を 2 回以上繰り返しても、このログは 1 行のまま
- [ ] `labels.ready` を変えた設定では、変えたラベル名が出る
- [ ] `--check` と、起動時のエラーで終わるときは出ない
- [ ] `docs/orchestrator.md` に、このログの説明がある

## 手がかり
- 起動は `packages/orchestrator/src/start.ts` の `start()`。`recover()` の後、`loop()` の前

## 対象外
- 待機中に、動いていることを定期的に知らせるログ
- run の中の進み具合の表示（#165）
- ログを人が読みやすい形にすること
