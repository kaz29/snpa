# D207: `snpa init --project` で、`start --all` の置き場に設定を作る

## 決定
- `snpa init --project [<名前>]` は、`~/.snpa/projects/<名前>/config.yaml` を作る。名前の既定は `origin` のリポジトリ名
- `runsRoot` は省略せず、`<プロジェクト>/runs` の絶対パスを書く
- 対象リポジトリの中には何も書かない。`--projects-dir` の指定で、作る場所が対象リポジトリの中になるなら止める（シンボリックリンクは解決して比べる）。`--project` が無いときの `snpa init` は変えない
- すでに設定があれば上書きしない。`-f` との併用は使い方の誤り
- 対象リポジトリに `.snpa/config.yaml` があっても作り、両方を同時に動かさないことと、移し方を案内する

## 理由
- `start --all` を使うのに、リポジトリごとに `-f` で場所を書き、`runsRoot` の行を消す手間があった
- `runsRoot` を書いておけば、設定を `-f` で指定して 1 件だけ動かしても、同じ場所を使う
- `--project` は値を省略できるが、`parseArgs` は扱えない。真偽値にして、名前は位置引数で受け取る
- 前の設定があっても止めないのは、記録を引き継がずに新しく始める使い方もあるため。二重起動の検査は `runsRoot` ごとで、2 つの設定の同時の起動は見つけられないので、案内を出す

## 残ること
- 同じリポジトリを別の名前で作ることは止めない。`snpa start --all` が起動時に誤りにする
- 既存の `.snpa/config.yaml` は、手で移す（[packages/cli/README.md](../../packages/cli/README.md)）

## 関連
- 実装: `packages/orchestrator/src/init.ts`、`projects.ts`
- 指示書: [docs/specs/issue-207.md](../specs/issue-207.md)
