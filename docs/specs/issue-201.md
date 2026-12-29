## 背景
`snpa start` の設定は JSON を手で書く必要がある。スタックの定義は YAML なので形式がそろわず、コメントも書けない。コミットの作者は `git.userName` / `userEmail` で変えられるが、利用者向けの README に案内が無く、書かなければ `agent-orchestrator` になる。

## 動作

### `snpa init [-f <path>] [--stack <name>]`
対象リポジトリの中で実行し、設定ファイルを作る。既定の場所は、リポジトリの直下の `.snpa/config.yaml`。

書くもの:

| 項目 | 値 |
|---|---|
| `repo` | `origin` から owner、name、cloneUrl、既定のブランチ |
| `runsRoot` | `.snpa/runs` の絶対パス |
| `proposer` | `snpa propose claude` |
| `git.userName` / `userEmail` | ホストの `git config` の `user.name` / `user.email` |
| `defaultStack` | `--stack` があるときだけ |

- 各項目に、短いコメントを付ける
- 設定はコミットしない。`.snpa/.gitignore` に `*` を書き、リポジトリの `.gitignore` は変えない
- `-f`（`--file`）で、作る場所を指定する。Git に無視されない場所なら、コミットしないように知らせる
- すでにあるファイルは上書きせず、そのことを示して止める
- `user.name` / `user.email` が無ければ、その項目は書かず、設定のしかたを知らせる
- Git のリポジトリでない、`origin` が無い、owner と name が読み取れないときは、理由と直し方を示して止める
- `--stack` が無ければ、`defaultStack` の書き方を知らせる

### `snpa start [--check] [-f <path> | <config>]`
- 指定が無ければ、リポジトリの直下の `.snpa/config.yaml` を読む。無ければ `snpa init` を案内して止める
- 設定は YAML として読む。JSON は YAML として読めるので、今の `snpa start config.json` はそのまま使える

### 安全
設定の `proposer.command` と `sandbox.cli` はホストで実行される。指定なしで読む `.snpa/config.yaml` が Git に追跡されていたら、読まずに止める（リポジトリや AI の PR から来た設定を実行しない）。

## あわせて直すもの
- `packages/orchestrator/config.example.json` を YAML にする
- `packages/cli/README.md`: `snpa init` の使い方、YAML の設定例、`git.userName` / `userEmail`
- `docs/orchestrator.md`: 設定の形式と場所
- シェルの補完（`packages/cli/src/completion.ts`）
- `packages/orchestrator/package.json` に `yaml` を足す（配布物の依存には、すでにある）
- `docs/decisions/D<issue 番号>-*.md`
- `packages/cli/package.json` の `version`

## 確かめること
- `runsRoot` がリポジトリの中にあっても、run と `start --check` が動く（親のリポジトリの git の設定を拾わない）
- `.snpa/runs` の clone が、対象リポジトリのテストやビルドの対象になりうる。なる場合は、README で除外を案内する

## 変えないもの
- 未指定のときの作者（`agent-orchestrator`）
- `runsRoot` の相対パスは、起動した場所から見る
- `request.json` などの、sandbox との契約は JSON のまま

## 関係する主なファイル
- `packages/orchestrator/src/start.ts`（`readArgs`、`readJson`、`withSelf`）
- `packages/orchestrator/src/orchestrator/config.ts`（`Config`）
- `packages/cli/src/main.ts`
- YAML の読み方は `packages/sandbox/src/stack.ts` に合わせる
