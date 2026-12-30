# D204: 複数の run は、`snpa status` に runsRoot か `--all` を渡して一覧にする

## 決定
- `snpa status <dir>...` は、`status.json` のある run を 1 つ渡したときは今までどおり詳細を出し、それ以外は下の run の一覧を出す
- `snpa status --all` は、`snpa start --all` と同じプロジェクトの run を 1 つの一覧にする。設定が壊れたプロジェクトがあっても、全体は止めない
- 区分は `status.json` と `stops/` だけで決める。`state.json` は、run を見つけるために有無だけを見て、中身は読まない。何も書かない
- 次は、一覧を出さずに 30 にする: 無い `<dir>`、run 自体の `<dir>`、場所の重なり（`--all` の `runsRoot` を含む）、`<dir>` 全体で run が 0 件
- 再開の後で `status.json` がまだ無い run は「再開待ち」に、停止も `status.json` もまだ無い run は「準備中」にする
- `running` のまま heartbeat が最後の停止の解決より古ければ、解決の理由で区分を決める
- `--follow` は端末の別画面を書き換える。端末でなければ 30

## 理由
- `status --follow` は 1 件だけで、run の数だけ端末が要る。`watch` は変化だけで、今の状態が分からない
- 今の `status` は runsRoot を渡すとエラーになるだけなので、広げても今の使い方は変わらない
- 設定で `runsRoot` を変えたプロジェクトは、`~/.snpa/projects/*/runs` では拾えないので、`--all` は設定を読む
- オーケストレーターは起動のたびに `status.json` を退避するので、`status.json` と `stops/` だけで探すと、起動中や再試行待ちの run が漏れる
- sandbox が強制終了されると `running` が残り、終わった run がいつまでも「応答なし」に見える
- 場所が重なると、同じ run が 2 回出て、件数が実際と合わなくなる
- `<dir>` に run 自体が混ざるのは `runs/*` のような指定の誤りで、黙って一覧にすると意図と違うものが出る
- 別画面にすると、端末の大きさが変わっても、前の表示が残らない

## 選ばなかった案
- **Web UI**: 待ち受けの安全対策と、画面の保守が増える
- **新しいコマンド**: `status` を広げれば足りる
- **`--all` だけにする**: 1 リポジトリの `snpa start` と、`snpa run` の run を見られない

## 残ること
- 一覧からの回答や停止などの操作は無い
- 自動の再試行を待つ run は `state.json` を読まないと分からないので、「失敗（再試行できます）」と添えるだけにする

## 関連
- 実装: `packages/sandbox/src/status-list.ts`、`packages/cli/src/status-all.ts`
- 指示書: [docs/specs/issue-204.md](../specs/issue-204.md)
