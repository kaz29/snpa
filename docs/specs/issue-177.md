## 何が起きるか
複数の `snpa start` に同じ `runsRoot` を使わせても、起動時に止まらず、互いの run を壊す。複数のリポジトリを 1 台で動かすとき、`config.json` を写して `runsRoot` を変え忘れると起きる。

- 後から起動したほうが、先に動いている sandbox を「前回の残り」とみなして止める
- 先のほうの実行中の run や再試行待ちの run を、後のほうが自分のものとして再開しようとする
- runId は `issue-<番号>` だけなので、別のリポジトリの同じ番号の issue と、記録や clone の場所が重なる。同時に動かさず、順に使った場合も同じ

## 根拠
コードを読んで見つけた。実際に 2 つ起動しての再現はしていない。

- `recover()`（`packages/orchestrator/src/orchestrator/orchestrator.ts`）は、`runsRoot` にあるすべての run について `stopOrphan` を呼び、`running` の run を再開の対象にする。別のオーケストレーターが動いているかは確かめない
- `runIdFor`（同じファイル）は、リポジトリの名前を含まない
- コンテナや volume の名前は `outputDir` の絶対パスから作るので、`runsRoot` が別なら重ならない（`docs/container.md`）

## 動作
1. `snpa start` は、同じ `runsRoot` を使う別の `snpa start` が動いていれば、起動せずに終わる。リポジトリが同じでも違っても止める
2. `snpa start` は、`runsRoot` が別のリポジトリの記録に使われていれば、動いているものが無くても、起動せずに終わる
3. どちらも、`runsRoot` の場所、相手（1 は PID、2 はリポジトリ）と、直し方（設定ごとに `runsRoot` を分ける）を示す
4. `snpa start --check` も、2 を NG として示す。1 は、動いている `snpa start` の設定を点検しただけのこともあるので、注意にとどめる

## 守ること
- 確認は `recover()` より前に行う。止まるときは、相手の run、記録、sandbox に触らない
- 前回が強制終了や電源断で終わっていても、人が手でファイルを消さずに起動し直せる。PID は使い回されるので、PID があるだけで「動いている」と決めない
- 動いているかを確かめられなければ、起動せずに理由を示す
- 2 つを同時に起動しても、両方が通ることがない
- 今ある `runsRoot` は、記録を移したり消したりせずに、そのまま使える
- runId、契約（`request.json` など）、設定の項目は変えない。実行時の依存は増やさない

## 受け入れ条件
- [ ] 同じ `runsRoot` で 2 つ目を起動すると、理由と直し方を示して 0 以外で終わり、1 つ目の sandbox と記録は変わらない
- [ ] 相対パスやシンボリックリンクで書き方が違っても、同じ場所なら検出する
- [ ] 別のリポジトリが使った `runsRoot` では、`snpa start` も `--check` も止まる
- [ ] 1 つ目を SIGKILL で止めた後、同じ設定で起動し直すと、run が続きから動く
- [ ] 残った PID が無関係のプロセスに使われていても、起動できる
- [ ] この変更より前の版で作った `runsRoot` で起動でき、途中の run が続きから動く
- [ ] `runsRoot` を分けた 2 つの `snpa start` は、同時に動く
- [ ] `packages/cli/README.md` に、複数のリポジトリを動かす方法（設定と `runsRoot` を分けて 1 つずつ起動する。`concurrency` はそれぞれの上限）がある

## 手がかり
- 起動は `packages/orchestrator/src/start.ts`、点検は `packages/orchestrator/src/check.ts` の `checkRunsRootAndSandbox`
- PID の使い回しを見分ける前例は、`packages/orchestrator/src/orchestrator/runner.ts` の `stopOrphan` と `commandLineOf`

## 対象外
- 1 つの `snpa start` で複数のリポジトリを扱うこと
- 複数の `snpa start` をまたいだ、同時実行数の上限
- 別々の `runsRoot` で、同じリポジトリを 2 つの `snpa start` が扱う場合の検出
