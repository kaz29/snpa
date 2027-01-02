# snpa

GitHub Issues を起点に、Docker サンドボックスの中の Claude に実装させ、人のレビューへ引き渡す CLI とオーケストレーター。

- `snpa run`: 指示書を 1 つ渡すと、テスト → 実装 → レビューを繰り返し、Draft PR を作る
- `snpa start`: 常駐し、`ai:ready` ラベルの付いた issue ごとに `snpa run` を動かす。質問や失敗で止まったら、人の回答を待つ

## 必要なもの
- macOS か Linux、Node.js 22 以上、git、Docker 28 以上
- Claude の認証: 環境変数 `CLAUDE_CODE_OAUTH_TOKEN`（`claude setup-token` で作る）か `ANTHROPIC_API_KEY`
- GitHub の認証: 環境変数 `GITHUB_TOKEN`。gh を使っているなら `export GITHUB_TOKEN=$(gh auth token)` で設定できる。clone と push には、手元の git の認証を使う
- 認証情報をプロジェクトごとに分けるなら、[プロジェクトごとの認証情報](#プロジェクトごとの認証情報)

`GITHUB_TOKEN` に fine-grained PAT を使うなら、対象のリポジトリに次の権限を付ける。

| 権限 | レベル |
|---|---|
| Issues | Read and write |
| Pull requests | Read and write |
| Contents | Read-only（PR の Draft を自動で外すか、同じ PAT を git の push にも使うなら Read and write） |

`snpa start` は、run が完了して `ai:review` を付けた後に、PR の Draft を外す（`snpa run` で作った PR は Draft のまま）。これには Contents の Read and write も要る。付けると、そのトークンで push もできるようになる。権限が足りず外せないときは、エラーのログを出して動き続けるので、手で「Ready for review」を押す。

issue のラベルを変える権限が無いと、`snpa start` は終了コード 1 で終わる。権限と、トークンの対象にリポジトリが入っているかを確かめて、起動し直す。

## インストール
```bash
npm install -g @snpa/cli
snpa doctor          # Docker や認証などの前提を点検する
```

### シェルの補完
コマンド、オプション、スタック名、回答を待っている run を Tab で補完できる。シェルの設定ファイルに 1 行足し、シェルを開き直す。

```bash
eval "$(snpa completion zsh)"    # ~/.zshrc の、compinit より後に書く
eval "$(snpa completion bash)"   # ~/.bashrc に書く
```

候補は Tab のたびに `snpa` に尋ねるので、`snpa` を更新しても設定し直さなくてよい。

### 認証が要る npm レジストリ
GitHub Packages などから取得するなら、スタックに `registries` を書き、トークンをホストの環境変数に入れる。

```yaml
# ~/.snpa/stacks/my-app/stack.yaml
extends: node-pnpm
registries:
  - scope: "@my-org"
    host: "npm.pkg.github.com"
    tokenEnv: "MY_NPM_TOKEN"
allowHosts: # 書くと継承元の一覧は置き換わるので、すべて書く
  - registry.npmjs.org
  - pkg-npm.githubusercontent.com # GitHub Packages が tarball を配る宛先
```

トークンは、コンテナの中の AI が読める。読み取りだけの専用のトークンを使う（GitHub Packages なら `read:packages` だけの classic PAT）。対応する範囲と残るリスクは [docs/registries.md](https://github.com/kaz29/snpa/blob/main/docs/registries.md)。

### 認証が要る Composer の取得元
GitHub の非公開リポジトリや、Private Packagist、Satis などから取得するなら、スタックに `composerAuth` を書き、認証情報をホストの環境変数に入れる。

```yaml
# ~/.snpa/stacks/my-app/stack.yaml
extends: php-composer
composerAuth:
  - type: github
    tokenEnv: MY_COMPOSER_GITHUB_TOKEN
```

認証情報は、コンテナの中の AI が読める。GitHub は、対象のリポジトリを絞り、権限を Contents の Read-only だけにした専用の fine-grained PAT を使う。書き方、対応する範囲と残るリスクは [D105](https://github.com/kaz29/snpa/blob/main/docs/decisions/D105-composer-auth.md)。

## 指示書を 1 つ実装させる
対象リポジトリの clone の中で実行する。作業は専用の clone で行うので、手元のファイルは変わらない。

```bash
snpa stacks list     # 使えるスタック（言語やパッケージマネージャーごとの実行環境）
snpa run --spec docs/spec/paging.md --stack node-pnpm
```

もう一度実行すると、続きから動く。質問で止まったときは、指示書を直して実行し直す。

小さな変更なら、指示書のファイルの代わりに、issue の本文を使える。

```bash
snpa run --issue 12 --stack node-pnpm
```

### 進み具合を見る
```bash
snpa status <dir>            # 今の状態を表示する。<dir> は run の出力先（out）か、その親
snpa status --follow <dir>   # 出来事を流し続ける。Ctrl+C で終わる。run には影響しない
```

`--follow` は、直近の起動の出来事を最初から表示し、端末では最後の行に今のフェーズと経過時間を出す。run が止まると結果を表示して待ち、再開すると続きを表示する。

複数の run は、一覧で見られる。`<dir>` に runsRoot を渡すか、`--all` を使う。

```bash
snpa status [--follow] <runsRoot>...   # その下の run の、回答待ち、実行中、完了などを一覧にする
snpa status --all [--follow]           # start --all のプロジェクトの run をまとめる。--projects-dir で置き場を変えられる
```

```
回答待ち 1 ・ 実行中 1 ・ 完了 1

🙋 order-api/issue-12  質問 2 件           12 分 0 秒前に停止
🔨 order-web/issue-15  実装（ループ 2/5）  8 分 12 秒経過
🍺 order-api/issue-9   完了                https://github.com/your-org/order-api/pull/41
```

`<dir>` が 1 つで `status.json` がある run なら、詳細を表示する。`--follow` の一覧は 1 秒ごとに書き換わり、端末でだけ使える。区分の決め方は[人用コマンド](https://github.com/kaz29/snpa/blob/main/docs/human-cli.md)。

## GitHub Issues から動かす
対象リポジトリの clone の中で、設定ファイルを作る。

```bash
snpa init --stack node-pnpm      # .snpa/config.yaml を作る
snpa start --check               # 起動せずに、設定と前提を点検する
snpa start
```

`snpa start` は、標準出力が端末なら「時刻、記号、文」の見やすい表示で、issue を待っていること、run の開始、停止と回答のコマンド、完了と PR の URL などを出す。端末でなければ（パイプ、ファイル、systemd など）1 行の JSON。端末でも JSON にするには `--json` を付ける。`NO_COLOR` があれば色を付けない。依存待ちや、あとでやり直すエラーは、同じものなら 10 分に 1 回だけ端末に出す（JSON はすべて出す）。

`snpa init` は、`origin` とホストの `git config` から、次のような `.snpa/config.yaml` を作る。

```yaml
repo: # 対象のリポジトリ
  owner: "your-org"
  name: "your-repo"
  cloneUrl: "https://github.com/your-org/your-repo.git" # clone 元
  baseBranch: "main" # 作業の起点と、PR の宛先
# run の clone と記録の置き場所
runsRoot: "/path/to/your-repo/.snpa/runs"
# 停止したときに、回答案を作るコマンド
proposer:
  command: [snpa, propose, claude]
# コミットの作者
git:
  userName: "Your Name"
  userEmail: "you@example.com"
# issue に stack: のラベルが無いときに使うスタック
defaultStack: "node-pnpm"
```

- `git.userName` / `userEmail` は、snpa が作るコミットの作者。ホストの `user.name` / `user.email` を書く。書かなければ `agent-orchestrator`（`agent-orchestrator@localhost`）になる
- 既定のブランチは、`git ls-remote` でリモートに問い合わせる。問い合わせられなければ作らない
- `origin` が github.com でないとき（GitHub Enterprise Server や SSH の別名）と、`origin` の URL に認証情報があるときは作らない。GitHub Enterprise Server では、設定を手で作り、`repo.apiBase` に `https://<host>/api/v3` を書く
- `.snpa/.gitignore` に `*` を書くので、設定はコミットされない。リポジトリの `.gitignore` は変えない
- 設定に知らない項目（書き間違いなど）があると、エラーになり起動しない。項目の場所（例: `repo.baseBrnach`）と、そこに書ける項目の一覧が出る
- `-f <path>`（`--file`）で作る場所を変えられる。`snpa start -f <path>`（または `snpa start <path>`）で読む。JSON で書いた設定も読める
- `-f` が無いと、リポジトリの直下の `.snpa/config.yaml` を読む。設定のコマンドはこのマシンで実行されるので、このファイルが Git に追跡されていたら読まない
- `.snpa` 自体か `.snpa/runs` が Git に追跡されていたら、`snpa init` は作らない（`-f` があっても同じ）。`.snpa/config.yaml` が追跡されているときも、`-f` で別の場所を指定しなければ作らない

`.snpa/runs` には対象リポジトリの clone ができる。テスト、lint、ビルド、エディタの検索などの対象が、ドットで始まるディレクトリを含むツールでは、`.snpa/` を除外する（例: Jest の `testPathIgnorePatterns` と `modulePathIgnorePatterns`、`.dockerignore`）。どのツールが拾うかは、確かめていない。

issue の本文に指示を書き、`ai:ready` ラベルを付けると着手する。本文は、指示書 `docs/specs/issue-<番号>.md` として PR に入る。`ai:ready` の後に本文を直したら、付け直す。

本文に HTML のタグやコメント、参照定義（`[名前]: URL`）、脚注があると、画面に見えない指示が混ざりうるので着手しない。引数や型引数などの表記（`<dir>` など）は、コード（バッククォートかコードブロック）に入れれば通る。ただし、次はコードの中でも通らない。

- `<pre` か `<code` の文字列がある
- `<` の直後に英字などが続く書き方と、`&lt;` などの文字参照の両方がある
- 行頭の `[名前]:` を、コードブロックではなくインラインコードに書いた

通らない文は、消すか、指示書をファイルにする。

リポジトリにある指示書を使うなら、本文に `spec: <指示書のパス>` の行を書く。

### 複数のリポジトリを動かす
1 つの設定が扱うのは 1 つのリポジトリ。複数のリポジトリは、プロジェクトごとの設定を置き場に並べて、1 つのプロセスでまとめて動かせる。

```
~/.snpa/projects/
  order-api/
    config.yaml      # snpa start の設定と同じ形
    runs/            # clone と記録（snpa が作る）
  user-api/
    config.yaml
```

```bash
snpa start --all --check         # 全部を点検する
snpa start --all --max-runs 4    # 全部を常駐させる
```

`config.yaml` は、対象リポジトリの clone の中で `snpa init --project` を実行して作る。対象リポジトリの中には何も書かない。置くのは設定と `runs/` だけで、作業用の clone は置かない。

```bash
cd ~/dev/order-api
snpa init --project --stack node-pnpm    # ~/.snpa/projects/order-api/config.yaml を作る
snpa init --project orders               # 名前を指定する
```

- 名前の既定は `origin` のリポジトリ名。空、`/` を含む、`.` で始まる名前は使えない
- `runsRoot` には `~/.snpa/projects/<名前>/runs` の絶対パスを書く
- すでに設定があれば上書きしない。別の名前を指定する
- `-f` とは一緒に使えない。置き場は `--projects-dir <dir>` で変える。対象リポジトリの中になる場所には作らない
- 対象リポジトリに `.snpa/config.yaml` があっても作り、次の移し方を案内する。二重起動を見つけられないので、両方を同時に動かさない

#### 既存の `.snpa/config.yaml` から移す
そのリポジトリの `snpa start` を止めてから、設定だけを移す。先に `snpa init --project` で作っていたら、その設定を置き換える。

```bash
mkdir -p ~/.snpa/projects/order-api
mv ~/dev/order-api/.snpa/config.yaml ~/.snpa/projects/order-api/config.yaml
snpa start --all --check
```

`snpa init` で作った設定の `runsRoot` は絶対パスなので、書き換えずに、今の記録（`.snpa/runs`）をそのまま使える。`runsRoot` を相対パスで書いていたら、同じ場所を指す絶対パスに直す。`.snpa/runs` と `.snpa/.gitignore` は、移さず、消さない。


- 置き場は `--projects-dir <dir>` で変えられる。`.` で始まる名前は無視する
- `runsRoot` は省略でき、`<プロジェクト>/runs` になる。書くなら絶対パスで書く
- 設定に誤りがあれば、すべてまとめて示して、1 つも起動しない。`config.yaml` が無いディレクトリ、シンボリックリンクのプロジェクト、同じリポジトリや `runsRoot` の重複も誤り
- 同時に動く run の合計は `--max-runs`（既定 3）まで。各設定の `concurrency` も効く。空いた枠は、待ち始めたプロジェクトから順に使う
- 1 つのプロジェクトの失敗では、ほかは止まらない。ラベルを変える権限が無いプロジェクトは、それだけを止めて、`snpa start` は最後に 1 で終わる
- `GITHUB_TOKEN` は、すべてのリポジトリに権限を付ける。リポジトリごとに分けるなら「プロジェクトごとの認証情報」
- `repo.apiBase` が違うプロジェクトは、まとめて動かせない（トークンを別のホストに送らないため）。github.com と GitHub Enterprise Server を併用するなら、置き場を分け、それぞれの `GITHUB_TOKEN` で `snpa start --all --projects-dir <dir>` を起動する
- プロジェクトの追加や削除、設定の変更は、起動し直すと反映する
- 見張りと停止の一覧は、`--all` で全プロジェクトをまとめる（下の「全プロジェクトをまとめて見張る」）
- 回答は、プロジェクトの `runs` を指定する（例: `snpa reply ~/.snpa/projects/order-api/runs`）

#### プロジェクトごとの認証情報
指定しなければ、全プロジェクトが起動した環境の `GITHUB_TOKEN` と Claude の認証情報を使う。分けるときは、`config.yaml` に、値の入った**環境変数の名前**を書く。値は書かない。1 件の `snpa start` でも同じように効く。

```yaml
auth:
  githubTokenEnv: GITHUB_TOKEN_ORDER_API
  anthropicApiKeyEnv: ANTHROPIC_API_KEY_ORDER_API   # サブスクリプションなら claudeOauthTokenEnv
```

```bash
export GITHUB_TOKEN_ORDER_API=...
export ANTHROPIC_API_KEY_ORDER_API=...
snpa start --all
```

| 設定 | 使う認証情報 |
|---|---|
| `auth` が無い | 起動した環境の共通の値 |
| `githubTokenEnv` だけ | GitHub は専用、Claude は共通 |
| `claudeOauthTokenEnv` か `anthropicApiKeyEnv` | Claude は指定したものだけ。共通の 2 つは、どちらも渡さない |
| Claude の 2 つを両方書いた | 設定の誤り |

- 名前に使えるのは、大文字、数字、`_`（先頭は数字以外）
- 指定した環境変数が無いか空なら起動しない。共通の値には戻さない。`--check` では、そのプロジェクトの NG にする
- 全プロジェクトが `githubTokenEnv` を書いていれば、共通の `GITHUB_TOKEN` は無くてよい
- 子プロセス（sandbox、proposer、git、`--check` の点検）には、そのプロジェクトの値を `GITHUB_TOKEN` などのいつもの名前で渡す。どれかのプロジェクトの `auth` に書いた名前の変数は渡さない。`githubTokenEnv` を指定したプロジェクトには、`GH_TOKEN`、`GH_ENTERPRISE_TOKEN`、`GITHUB_ENTERPRISE_TOKEN` も渡さない
- Claude の認証情報を指定したプロジェクトには、`claude` がそれより優先する `ANTHROPIC_AUTH_TOKEN` と、提供元を切り替える `CLAUDE_CODE_USE_BEDROCK` などの変数も渡さない
- 渡さない認証情報と同じ値の変数は、別の名前でも渡さない。起動時と `--check` で、その名前を示す（`hooks.review` のコマンドには渡るので、そのことも示す）。git の credential helper からも見えなくなるので、clone や push の認証に使っているなら、helper が別の認証情報を読むように設定する
- 取り除けるのは、一緒に起動したプロジェクトの `auth` に書いた名前だけ。1 件の `snpa start` では、同じシェルにある別のプロジェクト用の変数が、子プロセスから見える。見せたくなければ、その変数を設定していないシェルで起動するか、`--all` でまとめて起動する
- clone と push は、今と同じくホストの git の認証を使う（[docs/orchestrator.md](https://github.com/kaz29/snpa/blob/main/docs/orchestrator.md)「認証情報」）
- `snpa status --all` は認証情報を使わないので、環境変数が無くても動く

#### GitHub の API の要求数の目安
偽の GitHub で数えた、確認 1 回（`pollIntervalMs`、既定 30 秒）あたりの、リポジトリ 1 つの要求数。

| 状態 | 要求 | 既定の間隔で 1 時間あたり |
|---|---|---|
| 着手できる issue が無い | 1 件 | 約 120 件 |
| 枠の空きを待っている | 2 件 | 約 240 件 |
| 依存の issue が閉じるのを待っている | 約 3 件（待っている issue が 1 件のとき） | 約 360 件 |

このほか、issue が開いたままの完了した run は、10 分（`sandbox.cleanIntervalMs`）ごとに 1 件ずつ確かめる。実行中の run や、本文を指示書にする issue の GraphQL の要求も加わる。

GitHub の上限はトークンの持ち主ごとで、REST は通常 1 時間に 5,000 件（`gh` などほかの利用と合わせた数）。既定の間隔なら、20 リポジトリで何も無いときに約 2,400 件になる。これより多いときは、各設定の `pollIntervalMs` を長くする（リポジトリの数 × 2 秒以上が目安）。上限に達すると、全プロジェクトが、戻る時刻まで要求を止める。

設定を指定して、リポジトリごとに `snpa start` を 1 つずつ動かすこともできる。このときは `runsRoot` を分ける。合計の上限は無い。

```bash
snpa start -f config-app.yaml    # runsRoot: ./runs-app
snpa start -f config-web.yaml    # runsRoot: ./runs-web（別の端末で）
```

`runsRoot` の取り違えは、起動時に止める。

- 同じ `runsRoot` を使う `snpa start` が動いていれば、2 つ目は起動しない（同じマシンの中でだけ検出する）。同時に起動すると、両方が止まることがある
- 一度起動した `runsRoot` は、そのリポジトリのものになる。持ち主は `<runsRoot>/snpa-owner.json` に残り、run の記録がすべて消えても、別のリポジトリ（`repo.apiBase` / `owner` / `name` のどれかが違う）では起動しない

リポジトリの名前を変えたり移管したりして、同じ `runsRoot` を使い続けるときは、`snpa start` を止めた状態で、`<runsRoot>/snpa-owner.json` の `apiBase` / `owner` / `name` を新しい値に書き換える。

このファイルがまだ無い `runsRoot`（0.5.0 以前の版で使っていたもの）では、以前の名前の run が残っていると起動しない。残っている run がすべて同じリポジトリのものなら、次の形で新しい値を書いたファイルを作ると、続きから使える。別のリポジトリの run が混ざっているときは作らず、`runsRoot` を分ける。

```json
{"apiBase": "https://api.github.com", "owner": "<owner>", "name": "<name>"}
```

### 止まった run に回答する
質問や失敗で止まると、issue に `ai:blocked` などのラベルが付く。`snpa start` を動かしているマシンで回答する。`./runs` は、設定の `runsRoot` と同じ場所に読み替える（`snpa init` で作った設定なら `.snpa/runs`）。

```bash
snpa reply ./runs                               # 止まっている run と、質問、AI の回答案を表示する
snpa reply ./runs issue-12 resume --use-draft   # 回答案のまま再開する
snpa reply ./runs issue-12 resume --answer='b1=最大 50 件' --instructions "変更は小さく"
snpa reply ./runs issue-12 abort                # 中止する
```

一覧は、run ごとに、質問を区切り線（「質問 1/2」と質問の ID）で分け、質問、選択肢、AI の回答案、影響、根拠の順に出す。最後の「答えるには」のコマンドは、`<回答>` を書き換えてそのまま貼れる（回答の中の `'` は `'\''` と書く）。端末でなければ（パイプやファイル）色と折り返しは無く、`NO_COLOR` があれば端末でも色を付けない。

`b1` は、表示された質問の ID。質問への回答は、指示書に追記されて PR に入る。

### 完了したらコマンドを呼ぶ（hook）
設定に `hooks.review` を書くと、`snpa start` は run が完了して `ai:review` を付けた後に、コマンドをホストで実行し、stdin に JSON を渡す。レビューの依頼などを自動でつなげられる。書かなければ何もしない。`snpa run` からは呼ばない。

```yaml
hooks:
  review:
    command: [/path/to/request-review.sh] # シェルを通さずに起動する。相対パスは、起動した場所から見る
    timeoutMs: 60000 # 省略でき、既定は 60000
```

渡す JSON は次の形。`pr` は、PR の URL を取得できなかったとき `null`。題名や本文は入らないので、必要なら GitHub から読む。

```json
{
  "schemaVersion": 1,
  "event": "review",
  "deliveryId": "0b0e6c1e-6f0b-4c39-9d55-0a4b8f6f7a11",
  "runId": "issue-12",
  "repo": { "owner": "your-org", "name": "your-repo", "apiBase": "https://api.github.com" },
  "issue": { "number": 12 },
  "branch": "ai/issue-12",
  "baseBranch": "main",
  "pr": { "number": 34, "url": "https://github.com/your-org/your-repo/pull/34" }
}
```

- 0 以外の終了、時間切れ、起動の失敗は、`maxRetries` 回まで、`retryBackoffMs` から倍々に待ってやり直す。未完了の分は、再起動の後も続ける
- 同じ `deliveryId` で 2 回呼ぶことがある（成功を記録する前に `snpa start` が落ちた場合）。受け手は `deliveryId` で重複を見分ける
- 権限の不足で PR の Draft を外せなかったときは、Draft のまま呼ぶ。Draft の PR を扱わないなら、GitHub から PR の状態を確かめて対処する
- `ai:ready` を付け直すと、まだ成功していない前の完了の分は取りやめる
- コマンドの環境変数からは、`GITHUB_TOKEN`、`GH_TOKEN`、`GITHUB_ENTERPRISE_TOKEN`、`GH_ENTERPRISE_TOKEN`、`CLAUDE_CODE_OAUTH_TOKEN`、`ANTHROPIC_API_KEY`、`ANTHROPIC_AUTH_TOKEN` と、`auth.*Env` に指定した変数を除く。hook 用の認証は別の名前で渡す。除くのは名前だけなので、snpa と同じトークンを別の名前で置くと hook に渡る
- コマンドの出力はログに載せない。調べるときは、コマンドの側でファイルに残す
- `snpa start --check` は、コマンドが見つかって実行できるかだけを確かめる（実行はしない）

レビューを頼むスクリプトの例（`jq` と `gh` を使う。本物の GitHub では動かして確かめていない。実行の権限を付けて置く）。

```bash
#!/usr/bin/env bash
set -euo pipefail
input=$(cat)
delivery=$(jq -r .deliveryId <<<"$input")
url=$(jq -r '.pr.url // empty' <<<"$input")
[ -n "$url" ] || exit 0

export GH_TOKEN="$REVIEW_GITHUB_TOKEN" # GHES では GH_ENTERPRISE_TOKEN
# Draft のまま呼ばれることがあるので、PR の状態を確かめる
is_draft=$(gh pr view "$url" --json isDraft --jq .isDraft) # 代入にして、gh の失敗で止める
[ "$is_draft" = false ] || exit 0
# 2 回呼ばれても、コメントは 1 件にする
marker="<!-- snpa-delivery:$delivery -->"
bodies=$(gh pr view "$url" --json comments --jq '.comments[].body')
if [[ "$bodies" != *"$marker"* ]]; then
  gh pr comment "$url" --body "レビューをお願いします。 $marker"
fi
```

### Claude に見張りと取り次ぎを任せる
Claude Code のスキル `/snpa-watch` は、run の停止や完了を知らせ、人の返事を `snpa reply` で渡す。回答を決めるのは人。

```bash
snpa skill install           # 今のディレクトリの .claude/skills/snpa-watch/ に書き出す
snpa skill install --user    # ~/.claude/skills/snpa-watch/ に書き出す（どのディレクトリでも使える）
```

書き出した場所で Claude Code を開き、`/snpa-watch ./runs` を実行する。`snpa start --all` の run は、`/snpa-watch --all`（置き場を変えたなら `/snpa-watch --all --projects-dir <dir>`）でまとめて見張る。

`snpa` の版を上げたら、`--force` を付けて書き出し直す（`--user` で書き出したなら `--user --force`）。違う内容の `SKILL.md` があると、`--force` を付けない限り上書きしない。

見張りは、単体でも使える。読むだけで何も書かず、停止や完了などを 1 行ずつ出す。AI の書いた文は出さない。

```bash
snpa watch ./runs                                # Ctrl+C で終わる
snpa watch ./runs --since 2026-01-01T00:00:00Z   # この時刻より後に済んだ出来事も出す
```

#### 全プロジェクトをまとめて見張る
`snpa start --all` の run は、`--all` でまとめて扱える。置き場は `--projects-dir <dir>` で変えられる。

```bash
snpa watch --all --since 2026-01-01T00:00:00Z
snpa reply --all                                # 全プロジェクトの未解決の停止を表示する
```

```
監視開始 2026-12-31T01:05:29.368Z
order-api/issue-12: 停止 001（blocked、質問 2 件、回答案あり）
user-api/issue-12: 完了 https://github.com/...
```

- 各プロジェクトの設定の `runsRoot` を見る。run は `<プロジェクト>/issue-<N>` で示す
- `reply --all` は表示だけ。回答は、「答えるには」に出るコマンド（そのプロジェクトの `runsRoot` を指定する形）で書く
- 設定を読めないプロジェクトは、名前を示して残りを続ける。理由は `snpa start --all --check` で確かめる。`watch --all` は、見張れるプロジェクトが 1 つも無ければ、始めずに止まる
- `runsRoot` がまだ無いプロジェクトは、できたら見張る。見張りの途中で無くなる、読めなくなると、そのプロジェクトを 1 行知らせて残りを続け、戻ったら再開する
- `runsRoot` の重なりは誤り。プロジェクトの追加と削除は、起動し直すと反映する
- `--all` を付けずに置き場を渡すと、誤りになる

### herdr で回答待ちに気づく
`snpa start` を [herdr](https://herdr.dev/) のペインの中で動かすと、回答待ち（`blocked`）、実行中（`working`）、何も無い（`idle`）を herdr に伝える。件数と runId も添える。`--all` では、全プロジェクトを合わせた 1 つの状態にして、`order-api/issue-12` のように出す。設定は要らない。

### 実行中の run を 1 件だけ止める
issue から `ai:running` を外すか、`ai:needs-human` を付ける。1 分ほどで止まり、`resume` で続けられる。やめるなら issue を閉じる。

### 常駐させる
`snpa doctor` が示す `node` と CLI の絶対パスで起動する（Volta などの shim を挟むと、終了の合図が届かない）。shim 経由なら、`snpa start --check` でも注意が出る。更新は、止めてから行う。

## 詳しい説明
[設計ドキュメント](https://github.com/kaz29/snpa/tree/main/docs)（スタックの定義、設定項目、残るリスクなど）

## ライセンス
MIT
