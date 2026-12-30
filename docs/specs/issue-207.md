blocked by #206

関連: #201、#203

## 背景
#206 の `snpa start --all` は `~/.snpa/projects/<name>/config.yaml` を読む。今の `snpa init` が既定で作るのは対象リポジトリの中の `.snpa/config.yaml` なので、リポジトリごとに `-f` で場所を書くことになり、`runsRoot` もリポジトリの中のままになる。

## 動作
```bash
cd ~/dev/order-api
snpa init --project              # ~/.snpa/projects/order-api/config.yaml を作る
snpa init --project orders       # 名前を指定する
```

- 名前の既定は `origin` のリポジトリ名
- `runsRoot` には `~/.snpa/projects/<name>/runs` の絶対パスを書く
- `--projects-dir <dir>` で置き場所を変えられる（`snpa start --all` と同じ）
- すでに設定があれば、上書きせずに止め、別の名前を指定できることを示す
- 名前に使えないもの（空、`/` を含む、`.` で始まる）は、理由を示して止める
- `-f` との併用は使い方の誤り
- 対象リポジトリの中には何も書かない
- 作った後の案内は `snpa start --all --check` にする
- `--project` が無いときの動作は変えない

## 作り方
- `packages/orchestrator/src/init.ts` の書き込み先と `runsRoot` を選べるようにする。`origin` の読み取り、既定のブランチの問い合わせ、作者の設定は、今の処理を使う
- 置き場所の既定は、#206 の `projects.ts` と共有する
- `--project` は値を省略できるが、`parseArgs` は値の省略を扱えない。真偽値にして、名前は位置引数で受け取る

## 完了の条件
- [ ] 既定の名前、名前の指定、`--projects-dir`、既存の設定、使えない名前、`-f` との併用のテストがある
- [ ] 作った設定を `snpa start --all --check` が読めるテストがある
- [ ] 対象リポジトリの中に何も書かないテストがある
- [ ] 今の `snpa init` のテストが、そのまま通る
- [ ] `packages/cli/README.md` に使い方と、既存の `.snpa/config.yaml` からの移し方を書く（設定だけを `~/.snpa/projects/<name>/config.yaml` に移す。`runsRoot` は絶対パスなので、記録はそのまま使える）
- [ ] `docs/orchestrator.md`、使い方の表示、シェルの補完を合わせ、`docs/decisions/` に決定を足す
- [ ] `packages/cli/package.json` の `version` が公開済みなら上げる
