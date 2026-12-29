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


## 確定事項（Issue #177 / 承認: kaz）

### existing-root-mixed-or-unknown: この変更より前の版で作った runsRoot に、(a) 複数のリポジトリの記録が混ざっている場合と、(b) 記録はあるがどのリポジトリのものか分からない run がある場合、`snpa start` と `--check` はどうしますか？

持ち主の記録（`runsRoot` に書き残す、使っているリポジトリの記録）がまだ無い `runsRoot` では、残っている run の `out/request.json` の `github` から持ち主を判断する。

- 今の設定と別のリポジトリの run が 1 件でもあれば、`snpa start` は起動せずに終わり、`--check` は NG とする。複数のリポジトリの記録が混ざっている場合も同じ。見つかったリポジトリをすべて示し、直し方として新しい `runsRoot` を使うことを示す。残っている記録は移動も削除もしない
- リポジトリが分からない run（`request.json` や `github` が無いもの）は、今の設定のリポジトリのものとみなし、それだけを理由に止めない
- 「今ある `runsRoot` をそのまま使える」は、1 つのリポジトリだけで使ってきた `runsRoot` についての保証とし、混ざっている `runsRoot` は対象に含めない

### repo-identity-and-rename: 「別のリポジトリ」は何が違えば別とみなしますか（`repo.owner`/`name` だけか、`repo.apiBase` も含むか。大文字小文字の違いは同じとします）？ また、GitHub でリポジトリの名前変更や移管をして設定を直した場合も、止めてよいですか？

`repo.apiBase`、`repo.owner`、`repo.name` の 3 つがすべて同じなら同じリポジトリとし、1 つでも違えば別のリポジトリとする。大文字小文字の違いと、`apiBase` の末尾の `/` の有無は無視する。`repo.cloneUrl` は比べない。過去の run の記録から `apiBase` が分からない場合は、`owner` と `name` だけで比べる。

リポジトリの名前変更や移管の後に設定を直した場合も、別のリポジトリとして止める。GitHub への問い合わせによる同一性の確認はしない。同じ `runsRoot` を使い続けるときは、`snpa start` を止めた状態で、人が持ち主の記録を新しい名前に書き換える。この手順と持ち主の記録の場所を、エラーの文と `packages/cli/README.md` に示す。

持ち主の記録がある `runsRoot` では、その記録だけで持ち主を判断し、過去の run の記録に残る古い名前は判断に使わない。

### root-ownership-lifetime: runsRoot が「リポジトリの記録に使われている」状態は、run の記録が 1 件も無くても続きますか？（例: リポジトリ A で起動しただけで run を作らずに止めた後や、保持期間を過ぎて A の run がすべて消えた後に、同じ runsRoot で B を起動する）

一度 `snpa start` が起動した `runsRoot` は、run の記録が 1 件も無くなっても、そのリポジトリのものとして扱い、別のリポジトリでは起動しない。

- `snpa start` は、他の `snpa start` が動いていないことと持ち主が違わないことを確かめた後、`recover()` より前に、持ち主のリポジトリを `runsRoot` に書き残す。すでに持ち主の記録があれば書き換えない
- 持ち主の記録は、`runsRetentionDays` による削除の対象にしない
- `--check` は持ち主の記録を読むだけで、書かない
- 持ち主の記録が壊れていて読めないときは、起動せずに、記録の場所と理由を示す。`--check` は NG とする
- 別のリポジトリを動かすときは、別の `runsRoot` を使う
