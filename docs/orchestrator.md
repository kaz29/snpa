# オーケストレーター設計

実装: `packages/orchestrator`。エントリは `src/start.ts`（`snpa start`）、本体は `src/orchestrator/orchestrator.ts` の `Orchestrator`。

## 起動
```bash
snpa init [-f <path>] [--stack <name>]              # 対象リポジトリの中で、設定を作る
snpa init --project [<name>] [--projects-dir <dir>] [--stack <name>]        # --all の置き場に作る
GITHUB_TOKEN=... snpa start [--json] [-f <path> | <config>]                 # --json は「ログの出力」
GITHUB_TOKEN=... snpa start --all [--json] [--projects-dir <dir>] [--max-runs <n>]   # 「複数のプロジェクト」
```
`snpa` は `npm install -g @snpa/cli` で入るコマンド。リポジトリの中では `node packages/cli/bin/snpa.mjs` で動く（D41）。

`start.ts` は config を検証し、依存（`GitHubTracker` / `CommandProposer` / `GitOps` / `ProcessRunner`）を組み立てて `recover()` → `tick()` を `pollIntervalMs` ごとに回す。SIGINT/SIGTERM/SIGHUP（端末を閉じた）を受けると新しい sandbox の起動をやめ、動いている sandbox に SIGTERM を送り、すべて終わるまで待って終了する（`killGraceMs` を過ぎたものは SIGKILL。止めた run は次回起動時の `recover()` で再開）。起動の直前でラベルの更新を待っていた run も起動しない（state は `running` で保存済みなので、同じく `recover()` で再開する）。処理中の tick は 3 秒だけ待つ。作成中の回答案は、proposer を子プロセスごと止めて（SIGTERM、2 秒後に SIGKILL）中断し、順番待ちの分は始めない（次の起動で作り直す。「回答案の作成」）。別のプロセスグループで動かしている git と `clean` が残っていれば、終わるときに止める。常駐の仕組み（systemd など）の停止の猶予は `killGraceMs` より長くする。`node` が Volta の shim だと、shim に送った SIGTERM は本体に届かず、本体が動き続ける。`snpa` を Volta で入れたときの `snpa` も shim なので同じ。常駐させるときは、`snpa doctor` が示す `node` と CLI の絶対パスで起動し、本体に直接シグナルを送る。動いている間に `snpa` や `node` を更新すると、次に起動する sandbox が前の場所を見つけられないことがあるので、止めてから更新する。

常駐を始めるときは、issue を待ち始めたことを示す info のログを 1 回だけ出す。着手できる issue が無くても出るので、待機していることが分かる。`recover()` の後、最初に issue を確認する前に出す。`--check` や、起動時のエラーで終わるときは出さない。

```json
{"ts":"...","level":"info","message":"started; waiting for issues","repo":"your-org/your-repo","label":"ai:ready","runsRoot":"/path/to/runs"}
```

`repo` は `<owner>/<name>`、`label` は `labels.ready`、`runsRoot` は絶対パス。

### ログの出力
ログは標準出力に出す（`--check` の表示と起動時のエラーは別）。形は次で決まる（[D211](decisions/D211-start-log-view.md)）。

| 条件 | 形 |
|---|---|
| 標準出力が端末 | 見やすい表示（下記）。`NO_COLOR` があれば色を付けない |
| 端末でない（パイプ、ファイル、systemd など） | 1 行の JSON |
| `--json` を付けた | 端末でも 1 行の JSON。`--check` とは併用できない（終了コード 2） |

run が完了したら、次の info のログを 1 回出す。PR の URL を取得できなければ `pr` は `null`。

回答案を作るときは、始めに `drafting answers`、書けたら `drafted answers` の info のログを出す（項目は `runId` と `stopId`。再起動後の作り直しも同じ）。

```json
{"ts":"...","level":"info","message":"run succeeded","runId":"issue-12","pr":"https://github.com/your-org/your-repo/pull/41"}
```

#### 端末での表示
整形は `src/log-view.ts`。「日付と時刻、記号、run の名前、文」の順に出す。

```
12/30 14:03:10 👂 issue を待っています: your-org/your-repo（ラベル ai:ready）
12/30 14:03:22 🔨 issue-12  開始しました
12/30 14:11:47 🙋 issue-12  質問があるので止まりました: 不明点があり、進められません。
                  回答する: snpa reply /path/to/runs
12/30 14:11:49 💭 issue-12  回答案を作成しています
12/30 14:12:31 💡 issue-12  回答案を作成しました
                  回答する: snpa reply /path/to/runs
12/30 14:20:05 🔨 issue-12  再開しました
12/30 14:41:30 🍺 issue-12  完了しました: https://github.com/your-org/your-repo/pull/41
12/30 14:42:00 ❌ issue-15  issue を取得できません。あとでやり直します: fetch failed
```

| 種類 | 記号 | 色 |
|---|---|---|
| 待ち始めた | 👂 | 青 |
| run の開始、再開 | 🔨 | 青 |
| 完了 | 🍺 | 緑 |
| 停止（種類によらない） | 🙋 | 黄 |
| 回答案の作成の開始 | 💭 | 青 |
| 回答案の作成の成功 | 💡 | 黄 |
| 中止、issue が閉じたことによる終了 | 🚫 | 灰色 |
| ほかの warn | ⚠️ | 黄 |
| error | ❌ | 赤 |
| ほかの info | なし | 灰色 |

- run の名前は `runId`。無く `issue` だけなら `issue-<番号>`。`--all` では `order-api/issue-12` のようにプロジェクト名を付ける
- 停止は、種類、理由の 1 行目、回答のコマンドを出す。2 行目以降には AI の書いた文が入るので出さない（`snpa reply` で見る）
- 停止の記録に失敗した（`stopId` が無い）ときは、回答のコマンドの代わりに、`ai:ready`（設定の `labels.ready`）の付け直しを案内する
- 対応する文が無いログは、元の `message` と残りの項目（`key=value`）を出す。ログを足すときは `log-view.ts` に文も足す（テストが確かめる）
- 値は端末を操作する文字を除き、2 行目以降は字下げする
- 次のログは、時刻のほかがすべて同じなら、前に出してから 10 分間は出さない: 依存待ち、`…; will try again` のエラー、`tick failed`、`cannot tell whether a previous sandbox is still running; not starting`、`cannot confirm whether reply is reflected`。JSON はすべて出す

### 複数のプロジェクト（`--all`）
プロジェクトの置き場（既定は `~/.snpa/projects`）の `<名前>/config.yaml` を、1 つのプロセスでまとめて動かす（[D206](decisions/D206-start-all.md)）。使い方は [packages/cli/README.md](../packages/cli/README.md)。

```mermaid
flowchart LR
  subgraph P["snpa start --all（1 プロセス）"]
    A["order-api の Orchestrator<br/>tick のループ"]
    B["user-api の Orchestrator<br/>tick のループ"]
    S["全体の枠（--max-runs）"]
    L["rate limit の待ち<br/>（トークンごと）"]
  end
  A -- 予約 / 返却 --> S
  B -- 予約 / 返却 --> S
  A --- L
  B --- L
```

**読み込みと検証**（`src/projects.ts`）。置き場の直下のディレクトリがプロジェクトで、`.` で始まる名前とファイルは無視する。次の誤りはすべてまとめて示し、終了コード 2 で、1 つも起動しない。

- 置き場が読めない、プロジェクトが無い
- `config.yaml` が無い・読めない・形が不正、プロジェクトがシンボリックリンク
- `runsRoot` が相対パス（省略すれば `<プロジェクト>/runs`）
- `proposer` が無いか、消した `snpa propose copilot` のまま（`--check` では、点検の NG にする）
- `auth` に指定した環境変数が無いか空（`--check` では、点検の NG にする）。共通の `GITHUB_TOKEN` は、`githubTokenEnv` の無いプロジェクトがあるときだけ要る
- 同じリポジトリ（`apiBase` / `owner` / `name`。大文字と小文字、`apiBase` の末尾の `/` は区別しない）や、同じ `runsRoot`（シンボリックリンクは解決して比べる）のプロジェクトがある
- `repo.apiBase` が違うプロジェクトがある（大文字と小文字、末尾の `/` は区別しない）。共通の `GITHUB_TOKEN` があるので、混ざると無関係のホストにも送ってしまう。`--check` でも、要求を送る前に止める

重複は、設定の形が正しければ、ほかの誤り（相対パスの `runsRoot`、`proposer` が無い）があるプロジェクトも含めて調べる。相対パスの `runsRoot` は、指す場所が決まらないので比べない。

**起動**（`src/start.ts`）。1 件の `snpa start` も同じ経路を通る。全プロジェクトの `runsRoot` の占有と持ち主の確認（「runsRoot の占有と持ち主」）を、先に済ませる。1 つでも失敗したら、取得済みの占有を手放して 1 で終わる。

**全体の枠**（`src/orchestrator/slots.ts`）。同時に動く sandbox の合計を `--max-runs`（既定 3）までにする。各設定の `concurrency` も効く。

- 着手、自動の再試行、回答による再開は、準備（clone などの await）の前に枠を予約し、起動しなければ返す
- 枠は sandbox のプロセスが終わった時点で返す。結果の扱いをやり直している間は、枠を持たない
- 空きが無ければ、プロジェクトは待ちの列に入り、待ち始めた順に渡す。空きが、先に待っているプロジェクトの数より多いときだけ予約できる
- その回の tick で予約を求めなかったプロジェクト（issue が無くなった、取得に失敗した、自分の `concurrency` に達したなど）は、列から抜ける
- 枠は、待っているプロジェクトの次の tick まで、そのプロジェクトのために空けておく。`pollIntervalMs` が長いプロジェクトや、tick が長引いているプロジェクトがあると、その分の枠は空いたままになる

**失敗の分離**。tick のループはプロジェクトごとに独立している。状態ラベルを変える権限が無いプロジェクトは、その sandbox を終わらせてループを止め、ほかは続ける。`snpa start` は最後に 1 で終わる。全部止まったら、その時点で終わる。rate limit の待ちだけは、同じトークン（変数名ではなく値で比べる）のプロジェクトの間で共有する（`apiBase` は 1 つ）。

ログは、プロジェクトの行に `project`（置き場のディレクトリ名）を足す。`--check` は、プロジェクトごとに見出しを付けて順に点検し、NG が 1 件でもあれば 1。

### 設定の形式と場所
- 設定は YAML として読む。JSON も読める
- 場所は `-f <path>` か位置引数で指定する。指定が無ければ、リポジトリの直下の `.snpa/config.yaml`
- 指定なしで読む `.snpa/config.yaml` が Git に追跡されていたら、読まずに終了コード 2 で終える。`.snpa` や設定が追跡されたシンボリックリンクやサブモジュールの場合、リンクの先が追跡されている場合、OS が同じ名前とみなす別の文字（macOS の `.ſnpa` など）で追跡されている場合も同じ（`src/default-config.ts`、[D201](decisions/D201-init-and-yaml-config.md)）。指定した場所の設定は、追跡されていても読む
- `snpa init`（`src/init.ts`）は、`origin`、`git ls-remote --symref origin HEAD`、`git config` から設定を作る。`.snpa` 自体か `.snpa/runs` が追跡されていたら、`-f` があっても作らない（`runsRoot` の場所をリポジトリに決めさせない）。既定の場所に作るときは、上の条件で設定が追跡されている場合も作らない。使い方は [packages/cli/README.md](../packages/cli/README.md)
- `snpa init --project` は、同じ値を `<置き場>/<名前>/config.yaml` に書き、`runsRoot` はその下の `runs` の絶対パスにする（[D207](decisions/D207-init-project.md)）。対象リポジトリの中には何も書かないので、`.snpa` の追跡は調べない。名前が空、`/` を含む、`.` で始まるとき、設定がすでにあるとき、プロジェクトのディレクトリがシンボリックリンクのとき、作る場所が対象リポジトリの中のときは作らない。対象リポジトリに `.snpa/config.yaml` があれば、作った後に、両方を同時に動かさないことと移し方を案内する

### 認証情報（`auth`）
設定の `auth` に、値の入った環境変数の名前を書くと、そのプロジェクトだけ別の認証情報を使う（`src/orchestrator/auth.ts`、[D226](decisions/D226-project-auth.md)）。使い方は [packages/cli/README.md](../packages/cli/README.md)。

```mermaid
flowchart LR
  E["起動した環境<br/>GITHUB_TOKEN<br/>GITHUB_TOKEN_ORDER_API"] --> R{auth の指定}
  R -- ある --> A["order-api<br/>GITHUB_TOKEN = 専用の値"]
  R -- 無い --> B["user-api<br/>GITHUB_TOKEN = 共通の値"]
```

- プロジェクトごとの環境変数を `projectEnv` で作り、`GitHubTracker` のトークン、sandbox の `run` と `clean`、proposer、git、`--check` の点検に使う。`process.env` は書き換えない
- 一緒に動かすプロジェクトの `auth` に書かれた名前の変数は取り除き、値は `GITHUB_TOKEN`、`CLAUDE_CODE_OAUTH_TOKEN`、`ANTHROPIC_API_KEY` の名前で渡す
- `githubTokenEnv` を指定したプロジェクトには、`GH_TOKEN`、`GH_ENTERPRISE_TOKEN`、`GITHUB_ENTERPRISE_TOKEN` を渡さない
- Claude の項目を指定したプロジェクトには、`ANTHROPIC_AUTH_TOKEN` と、`CLAUDE_CODE_USE_` に `BEDROCK`、`VERTEX`、`FOUNDRY`、`ANTHROPIC_AWS`、`ANTHROPIC_GOOGLE_CLOUD`、`MANTLE` を続けた名前の変数を渡さない。ホストで動く `claude`（proposer）が、指定した認証情報より優先するため
- 取り除いた認証情報と同じ値（8 文字以上）の変数は、別の名前でも渡さない。名前を起動時のログと `--check` の注意に出す。完了の hook には渡るので、`hooks.review` があれば、そのことも注意に書く。そのプロジェクトに渡す認証情報と同じ値のものは残し、`registries` や `composerAuth` で使っていれば sandbox が止める。`COPILOT_GITHUB_TOKEN` は、取り除いた認証情報と同じ値でも残す
- 取り除いた変数は、git の credential helper からも見えない。clone や push の認証に使っているなら、helper が別の認証情報を読むように設定する
- 1 件の `snpa start` は、ほかのプロジェクトの設定を読まない。同じシェルにある別のプロジェクト用の変数は取り除けず、子プロセスから見える
- git の credential helper が `gh` だと、git の認証にも `GITHUB_TOKEN` が使われる。ただし GHES では `GITHUB_TOKEN` が git の認証に使われないことがある。その場合は、ホスト側で git の認証を設定しておく
- `--check` で `doctor` が通らないときは、`doctor` の出力（子プロセス内の名前で表示する）に、どの変数の値を渡したかを書き添える

### GitHub のトークン（`GITHUB_TOKEN`）に必要な権限
対象のリポジトリだけを選んだ fine-grained PAT なら、次の権限を付ける。オーケストレーターと sandbox（PR の作成）で同じトークンを使う。

| 権限 | レベル | 使うところ |
|---|---|---|
| Issues | Read and write | issue とラベルの一覧、ラベルの付け外し、付いた時刻、コメント、本文と編集時刻（GraphQL） |
| Pull requests | Read and write | Draft PR の検索と作成、本文の変更、完了した PR の Draft を外す（GraphQL） |
| Contents | Read-only（完了した PR の Draft を自動で外すなら Read and write） | PR の作成。無いと 422 `not all refs are readable` で失敗する |
| Metadata | Read-only | 自動で付く |

- 2026-12-27 に、非公開リポジトリと fine-grained PAT で確認した。Issues と Pull requests だけでは PR を作れず、Contents を足すと作れた
- 2026-12-29 に、同じ条件で、Draft を外す GraphQL を確認した。Pull requests が Read and write でも、Contents が Read-only だと `FORBIDDEN` で断られ、Read and write に変えると外せた。GitHub の文書には、必要な権限の記載が無い
- Contents を Read and write にすると、そのトークンで push もできるようになる。付けなければ PR は Draft のまま残るので、人が手で外す
- clone と push は、`GITHUB_TOKEN` ではなくホストの git の認証を使う。同じ PAT を git の認証にも使うなら、Contents を Read and write にする

### 状態ラベルを変える権限が無いとき
状態ラベルの変更が、権限の不足（rate limit ではない 403。`TrackerPermissionError`）で断られたら、`snpa start` は終了コード 1 で終える（D45）。着手、回答による再開、自動再試行、終わった run の後始末のどれでも同じ。`--all` では、そのプロジェクトだけを止める（「複数のプロジェクト」）。

- 着手や再開では、sandbox を起動しない
- 動いているほかの run は、SIGINT/SIGTERM/SIGHUP を受けたときと同じ手順で終わらせる
- 終える前に、必要な権限（Issues: Read and write）、トークンの対象に対象リポジトリが入っているかの確認、直した後の起動し直しを、エラーのログに 1 回出す
- 権限を直して起動し直すと、途中だった着手、再開、後始末は続きから動く。受理済みの回答は失わない。停止と完了のコメントは、起動し直した後に投稿する。ただし、着手前に止まった issue（本文が空など、state が無いもの）では、ラベルだけを付け、停止のコメントは投稿しない（内容は `stops/` にある）。権限が無いままなら、sandbox を起動せずに再び終える
- 通信の失敗、5xx、rate limit では終えず、次の tick でやり直す
- Pull requests と Contents の不足は対象外（PR の作成で失敗する。Draft を外すところで断られても終えない。「完了した PR の Draft を外す」）。`--check` でも書き込みの権限は確かめない

### 起動前の点検（`--check`）
```bash
GITHUB_TOKEN=... snpa start --check [-f <path> | <config>]
```
起動せずに、設定の値が実際に使えるかを点検し、結果と直し方をまとめて表示する（`src/check.ts`）。NG が 1 つでもあれば 1、引数や設定の形が不正なら 2 で終わる。GitHub とリモートのリポジトリは変更しない。常駐させるときと同じユーザーと環境変数で実行する。`auth` を指定したプロジェクトは、その認証情報で点検し、表の `GITHUB_TOKEN` は `githubTokenEnv` の変数に読み替える。指定した環境変数が無いか空なら、「認証情報」を NG にする（`githubTokenEnv` が無いときは、GitHub の項目を確かめない）。

| 項目 | 確かめること | NG にしないもの・確かめないこと |
|---|---|---|
| 起動のしかた | Volta などの shim を経由していない（`packages/common/src/shim.ts`）。経由していれば、代わりに使うコマンドを示す。経由していなければ項目を出さない | 常に注意に留める。`ps` が使えないなどで見分けられなければ、何も出さない |
| GitHub の issue | `GITHUB_TOKEN` で `labels.ready` の付いた issue の一覧を読める | 書き込みの権限（変更せずに確かめる方法が無い） |
| GitHub の PR | `GITHUB_TOKEN` で `baseBranch` と PR の一覧を読める | 書き込みの権限。公開リポジトリは権限が無くても読めるので、不足を見つけられない |
| issue の本文 | GraphQL でリポジトリを読める。本文を指示書にするときに使う | 読めなくても、`spec:` の行がある issue は動くので、注意に留める |
| ラベル | `labels.*` がリポジトリにある。`labels.ready` が無い、または大文字と小文字が違えば NG（GitHub は区別しないが、オーケストレーターは区別する） | `labels.ready` 以外が無いときは注意。付けるときに GitHub が作る |
| cloneUrl | 認証情報が埋め込まれていない。読めて、`baseBranch` がある | |
| push | 空のコミットを新しいブランチに `git push --dry-run` できる | ブランチの保護などの規則 |
| runsRoot | 一時ディレクトリを作れる（すぐ消す）。まだ無ければ、作れる親があるか。別のリポジトリのものでないか（「runsRoot の占有と持ち主」） | 同じ `runsRoot` を使う `snpa start` が動いていれば、注意に留める |
| sandbox.cli | `doctor` が通る。`defaultStack` があれば `--stack` で渡し、無ければすべてのスタックを見る | `doctor` の注意は、そのまま注意として表示する |
| proposer.command | `--check` を付けて実行すると 0 で終わる | AI の認証 |
| hooks.review.command | コマンドが見つかり、実行の権限がある。設定が無ければ項目を出さない | 依頼が飛ばないよう、コマンドは実行しない（表示にも書く） |

- `cloneUrl` と `push` は、run の clone と同じく `runsRoot` の下で点検する。`includeIf "gitdir:..."` でディレクトリごとに認証（`core.sshCommand` など）を切り替えていても、同じ設定が選ばれるようにするため
  - `runsRoot` の下に一時リポジトリを作り、`--git-dir` に指定して動かす。点検の後に消す。cwd は変えないので、相対パスの `cloneUrl` は起動した場所から見る
  - `runsRoot` がまだ無ければ、存在するいちばん近い親の下に作る（点検は `runsRoot` を作らない）。このときは、`runsRoot` の下だけに効く設定が読まれないので、run と判定が変わりうる。そのため OK は「注意」にし、NG は NG のまま、直し方（`runsRoot` を作ってから `--check` を実行し直す）を添える
  - 書き込めなければ `$TMPDIR` に作る（`runsRoot` は NG になる）
  - 一時リポジトリを作れなければ、「点検用の一時リポジトリ」を NG にし、`cloneUrl` と `push` は確かめない（リモートの問題ではないため）
- clone と push には、`GITHUB_TOKEN` ではなく、このマシンの git の認証（credential helper や SSH）を使う。パスワードなどの入力は求めず、失敗させる（点検中も run の途中も同じ。「git の時間の上限」）
- `snpa start` も、shim を経由していれば、常駐を始める前に同じ注意を warn のログに 1 回出し、そのまま動く。shim の PID に SIGTERM を送っても、本体には届かない
- sandbox CLI は run の出力先（`outputDir`）で動かすので、`sandbox.cli` の相対パスは見つからない。点検では `runsRoot` に作った一時ディレクトリで動かし、これを見つける

### herdr への状態の報告
`snpa start` を [herdr](https://herdr.dev/) のペインの中で動かすと、全 run をまとめた 1 つの状態を herdr に伝える（`src/herdr.ts`、D49）。設定は要らない。本物の herdr でも使っている（作者が確認）。自動テストは、引数を記録する偽のコマンドで行う。

上から順に調べ、最初に当てはまったものを伝える。

| 条件 | 状態 | メッセージの例 |
|---|---|---|
| 未解決の停止がある run が 1 件以上（`snpa reply <runsRoot>` の一覧と同じ基準） | `blocked` | `回答待ち 2 件: issue-12, issue-15` |
| `state.json` の `status` が `running` か `retry_wait` の run が 1 件以上 | `working` | `実行中 1 件: issue-18` |
| どちらも無い | `idle` | なし |

- 環境変数 `HERDR_ENV=1`、`HERDR_BIN_PATH`、`HERDR_PANE_ID` がそろっているときだけ伝える。`--check` と `snpa run` では伝えない
- `--all` では、全プロジェクトの `runsRoot` を合わせて 1 つの状態にし、`回答待ち 2 件: order-api/issue-4, user-api/issue-3` のように出す。権限の不足で止めたプロジェクトは含めない。読めない `runsRoot` は、前回読めた内容を使う。一度も読めていないものがあって、回答待ちも実行中も無ければ、`idle` とは決めずに何も伝えない
- `recover` の後に最初の状態を伝える。その後は tick とは別に 1 秒ごとに `runs/` を読み、状態かメッセージが変わったときだけ伝える
- 終了の合図や権限の不足で終わるときは、状態を取り消す。SIGKILL などで落ちた場合は取り消せない

```sh
"$HERDR_BIN_PATH" pane report-agent "$HERDR_PANE_ID" --source snpa --agent snpa --state blocked --message "回答待ち 1 件: issue-12" --seq <番号>
"$HERDR_BIN_PATH" pane release-agent "$HERDR_PANE_ID" --source snpa --agent snpa --seq <番号>
```

- `--seq` は時刻（ミリ秒）を元にし、再起動をまたいでも増える。herdr は前回以下の番号を無視する
- コマンドはシェルを通さずに呼び、3 秒で SIGKILL する。失敗しても run と終了は止めない。warn のログは、同じ理由が続く間は 1 回だけ出す。失敗した報告はやり直さず、次に状態かメッセージが変わったときに伝える
- 送るのは、状態、件数、runId だけ
- コマンドの環境変数は、`HERDR_*`、`PATH`、`HOME` など、要るものだけを渡す（`GITHUB_TOKEN` や Claude の認証情報は渡らない）
- `snpa start` は起動の最初に、自分の環境変数から `HERDR_` で始まるものを取り除く。sandbox や proposer の中の `claude` などが、同じペインに別の状態を伝えないようにするため

## Issue の書き方（人の入力）
- 本文に `spec: <指示書のパス>` の行（`parseSpecLine`）。無ければ、本文を指示書にする（[issue-spec.md](issue-spec.md)）。パスはリポジトリ内の相対パスに限る。絶対パス、`..` でリポジトリの外に出るもの、`.git` 配下は needs-human（`isSafeSpecPath`）。読み書きの直前にも、シンボリックリンク（リンク切れを含む）経由で外を指していないかを realpath で確認する（`resolveSpecFile`）。外を指していれば提案 AI に渡さず、回答も反映しない（回答を却下する）
- ラベル `stack:<名前>`（無ければ `config.defaultStack`）
- `blocked by #N`（N が open の間は着手しない。N を取得できないとき（番号の間違い、API の障害）も着手せず、次の tick で確かめ直す。`parseDependencies`）
- 着手させるときに `ai:ready` を付ける

## tick の処理順
1 回の `tick()` は次を順に実行し、何か処理した件数を返す（0 なら静か）。

1. **retryRecovery / flushLabels / flushCompletions**: 起動時の復旧に失敗した run の復旧をやり直す（「再起動復旧」）。次に、前回までに反映できなかった状態ラベル（`pendingLabel`）と、完了の記録（`completion`）に残った Draft の解除とコメントをやり直す。続けて、起動時に `state.json` を読めなかった run を止める（`stopUnreadableRuns`、「`state.json` を読めないとき」）。起動時に停止が未解決だった run は、issue が閉じていれば停止を閉じ、`blocked` の回答案が無ければ作り直す列に積む（`checkRecoveredStops`。「回答案の作成」）。
2. **drainFinished**: 終了した子プロセスの結果を振り分ける（`handleExit`）。shutdown で止めたもの（`cancelledByUs`）は何もしない。処理に失敗した結果（`state.json` を保存できないなど）は次の tick に残し、他の run の処理は続ける。人が止めた run の扱いは [stop-run.md](stop-run.md)「終了の結果との組み合わせ」。
3. **flushHooks**: 完了の hook のうち、終わったコマンドの結果を記録し、呼ぶ時が来たものを起動する（終わるのは待たない。「完了の hook」）。
4. **stopRequested**: 実行中の run のうち、人が `ai:running` を外す・`ai:needs-human` を付ける・issue を閉じる、のどれかをしたものに SIGTERM を送る。間をあけて 2 回確かめてから止め、終わるのは待たない（[stop-run.md](stop-run.md)）。
5. **startDueRetries**: 再試行待ちのうち時刻が来たものを `resume` で再起動（同時実行数の範囲内）。`pendingLabel` が無いのに、`ai:needs-human` が付いているか `ai:running` が無い（= 人が変えた）issue は再開せず、`needs_human` の停止を作る。閉じた issue は停止を作らず、state を `done` にしてラベルを外す。起動の失敗も再試行として数える（下記）。待つ間に `state.json` が無くなった run は、`needs_human` の停止にする（回答は `abort` のみ）。ただし、閉じた issue はラベルを外すだけにし、`ai:ready` が付け直されていれば dispatchReady に任せる。
6. **processReplies**: 全 run の `replies/` を見て、未処理の回答を適用または却下する。
7. **dispatchReady**: `ai:ready` の issue を事前点検し、空きがあれば起動する。

## ラベル遷移

```mermaid
stateDiagram-v2
  [*] --> ready: 人が付ける
  ready --> running: 事前点検OK・起動
  ready --> needs_human: spec/stack 不足・workspace準備失敗
  running --> review: succeeded
  running --> running: failed（再試行可。無応答も含む）
  running --> loop_exceeded: loop_exceeded
  running --> failed: failed（再試行不可、または再試行上限。無応答も含む）
  running --> blocked: blocked
  running --> needs_human: cancelled / ブロッカーが空 / 起動失敗が上限に到達 / 人がラベルで止めた
  running --> [*]: 人が issue を閉じた
  blocked --> running: resume（全質問に回答）
  loop_exceeded --> running: resume
  failed --> running: resume
  needs_human --> running: resume（着手処理中の停止を除く）
  loop_exceeded --> ready: 人が付け直す
  failed --> ready: 人が付け直す
  needs_human --> ready: 人が付け直す
  blocked --> [*]: abort（他の停止も同じ。ラベルをすべて外す）
  review --> [*]
```

`moveTo` は状態ラベルを常に 1 つに揃える（他の状態ラベルは外す）。ラベル名は `config.labels` で変更可能（既定は `ai:*`）。

ラベルの更新は、先に `pendingLabel` を state に保存してから行い、反映できたら消す。失敗しても例外にせず（権限の不足なら終了する。「状態ラベルを変える権限が無いとき」）、次の tick や再起動後に `flushLabels` でやり直す（state が無い run ではメモリ上だけに持つ）。残っている間は `dispatchReady` の対象にしない。やり直すときに `ai:ready` が付いていれば、付いた時刻を `pendingLabel.since` と比べ、後なら着手処理に任せ、以前なら `ai:ready` も外して更新する。反映するラベルが `ai:running` / `ai:blocked` なら、時刻によらず `ai:ready` も外す。

### 停止の記録（recordStop）
人の対応が要るときは、種類によらず次の順に行う。仕様は [human-loop.md](human-loop.md)「停止の記録」。

1. `stops/<stopId>.json` を書く。前の未解決の停止は `superseded` で閉じる
2. `state.json` があれば `status` を `waiting_human` にし、`currentStopId` と `pendingLabel` を保存する。先に行うので、この後のラベル変更に失敗しても再起動時に run は再開されない
3. 状態ラベルを更新する
4. 停止の種類とファイルの場所だけを issue にコメントする（失敗してもログだけ）

### 停止の前の push
`resume` で続けられる停止のうち、`failed`、中断（`cancelled`）、起動の失敗、人がラベルで止めたとき（[stop-run.md](stop-run.md)）は、記録する前にオーケストレーターが作業ブランチを push する。中断や失敗で終わった sandbox は push していないことがあるため。force はしない。ほかの run を長く待たせないよう、この push は 1 分で打ち切る（`STOP_PUSH_TIMEOUT_MS`）。

次のときは push しない。

- 認証情報が見つかって止まったとき（`TOKEN_IN_COMMIT`）。sandbox も push しない（[registries.md](registries.md)）
- 起動の失敗が、git の時間切れだったとき。続けて試しても、待つ時間が延びるだけのため

push できなくても、しなくても、停止は記録し、`message` に案内を足す。その後の続け方で、手元のコミットと書きかけの扱いが変わる。

| 続け方 | `work/` の push していないコミット | 書きかけの変更 |
|---|---|---|
| `resume` で回答する | 残る（人の push と分かれていれば、取り込みに失敗して起動できない） | 残る |
| `ai:ready` を付け直す | 作業ブランチから外れる。リモートの作業ブランチの内容から始める | 捨てる |

例: 無応答で再試行を使い切った run は、途中のコミットを push してから `ai:failed` になる。`ai:ready` を付け直しても、そのコミットから続く。

## run の内部状態（`state.json` / `RunStateFile`）

| 項目 | 説明 |
|---|---|
| `status` | `running` / `retry_wait` / `waiting_human` / `done` |
| `retries`, `retryAt` | 再試行回数と次回時刻 |
| `loopStart` | 次の起動で `request.loopStart` に渡すループ番号（[contract.md](contract.md)） |
| `round` | `blocked` で止まった回数（往復の回数）。`maxProposalRounds` を超えたら回答案を作らない |
| `currentStopId` | 最後の停止 |
| `lastClosed` | 最後に解決した停止と理由、適用した回答。`receipts/` と `closed.json` を書く前に落ちたとき、ここから補う |
| `instructions` | 適用した回答の指示。次の停止・仕切り直し・終了で消す |
| `resolutions` | 承認済み解消内容（累積し、再開のたびに request に入れる） |
| `needsClean` | 起動した後、まだ片付けていない。issue が閉じて `clean` が成功したら `false` に戻す |
| `pendingLabel` | issue にまだ反映できていない状態ラベル。`label: null` は「すべて外す」 |
| `completion` | 完了の記録。`id`、完了した時刻の `since` と、残っている用事の `ready`（Draft を外す PR の番号）と `comment`（issue に投稿する本文）。下記「完了の記録」 |
| `reviewHook` | まだ成功していない完了の hook。`id`（`deliveryId`）、完了した時刻の `since`、`pr`、失敗した回数の `failures`、次に呼ぶ時刻の `retryAt`（「完了の hook」） |
| `issueSpec` | 指示書としてコミットした issue の本文（[issue-spec.md](issue-spec.md)）。`spec:` の行で指定した run には無い |
| `issueTitle` | 着手したときの issue の題名（下記「issue の書き換え」） |
| `branch`, `baseSha`, `specPath`, `stack`, `issueId`, `issueNumber` | |

知らない項目は、入れ子のオブジェクトの中も含め、保存しても残す。新しい版が書いた項目を、古い版に戻したときに失わないため。

### issue の書き換え
issue の作者は、いつでも題名と本文を書き換えられる。起動には、着手したときの内容を使う。

| 内容 | 決まるとき | その後の書き換え |
|---|---|---|
| 題名（AI への入力、コミット、PR に入る） | 着手（`issueTitle`） | 再試行、再起動後の復旧、回答後の再開には影響しない |
| `spec:` のパスとスタック | 着手（`specPath`、`stack`） | 同上 |
| 指示書にする本文（`spec:` の行が無いとき） | `ai:ready` を付けたとき。着手のときにコミットする | 付けてから着手するまでに編集されていたら、着手せずに止める。着手の後は同上 |
| `blocked by #N` | 着手 | 見ない |

- 着手し直すのは、人が `ai:ready` を付け直したときだけ。そのときは、すべて読み直す
- 指示書にする本文を除き、`ai:ready` を付けてから着手するまでの書き換えは、そのまま使われる。空きが無ければ、待つ時間は長くなる。**`ai:ready` を付ける人が、内容に責任を持つ**。`spec:` で指せるのはリポジトリ内のファイルだけなので、書き換えても、リポジトリに無い指示は渡せない
- run を起こせるのは、`ai:ready` を付けられる人。GitHub では、リポジトリの triage 以上の権限が要る。issue テンプレートの `labels` に `ai:ready` を書くと、権限の無い人の issue にも付くので、書いてはいけない

### `state.json` を読めないとき
JSON の破損・スキーマ不一致・読み取り失敗は「state なし」と区別する（`loadState` が `StateUnreadableError` を投げる）。その run だけを `needs_human` の停止にし（回答は `abort` のみ）、他の run は続ける。壊れたファイルは上書きせずに残し、場所と理由を停止に書く。以下「引き渡す」はこの停止を作ること。

| 見つけた時点 | 処理 |
|---|---|
| 起動時（`recover`） | ログに残し、次の tick で issue を確認する。open で `ai:running` か `ai:blocked` が付いていれば引き渡す。完了済みの issue への通知や、再起動のたびの重複コメントを避けるため、それ以外はログだけ。issue を取得できなければ次の tick でやり直す。`issue-<N>` 以外のディレクトリもログだけ |
| 着手時 | 新規扱いにせず、workspace を準備する前に引き渡す |
| 再試行時・`resume` の適用時 | 引き渡す（届いていた回答は却下する） |
| run の終了時 | 終了結果（あれば PR の URL も）を添えて引き渡す。`state.json` が無くなっていた場合も同じ |

人がファイルを修復して `ai:ready` を付け直すと resume する。修復できなければ別の場所に移すと新規になる（`resolutions` は引き継がれない）。

## 着手（dispatchReady）
1. `running` / 再試行待ちにある run、`ai:blocked` 併記の issue は除外。GitHub の一覧は反映が数秒遅れるので（実測で 3〜6 秒）、`getIssue` で取り直し、閉じているか `ai:ready` がもう無ければ着手しない。取得に失敗した issue は次の tick でやり直す
2. 事前点検（規則だけ。下記「事前点検の範囲」）: stack が無い、`spec:` の行かパスが不正（上記）、`spec:` の行が無く本文も空、のどれかなら `needs_human` の停止。`blocked by #N` が open か、取得できなければスキップ（ラベルは ready のまま。ほかの issue の着手は続ける）。本文を指示書にするなら、続けて `ai:ready` の後に編集されていないかを確かめる
3. `GitOps.prepareWorkspace`: clone → fetch → 書きかけを捨てる → 作業ブランチをリモートから再利用 or base から作って push。`work/` が残っていれば、未コミットの変更と追跡していないファイルを捨てる（stash にも git の中にも残さない。`.gitignore` の対象は残る）。権限などで消せないものがあれば、warn のログに出して続け、切り替えられるかは checkout に任せる。`setup` が作ったファイルも消えうるので、`out/setup-hash` を消して、次の起動で `setup` をやり直させる。手元のブランチはリモートの位置に合わせるので、push していないコミットは作業ブランチから外れる
4. 既存 state があれば（= 人が付け直した。読めない場合は 3 の前に needs-human）`syncBranch` で人の push を取り込み、`retries`・`round`・`loopStart` を 0 に戻して **resume**。無ければ `branch_created` を記録して **new**。本文を指示書にするなら、ここでコミットして push する。未解決の停止があれば `restarted` で閉じる
5. `prepareRun` で state を用意し、1 回で保存する。続けて `launch` がラベルを `ai:running` にし、`RunRequest` を組み立てて `ProcessRunner.start`。ラベルの更新に失敗しても起動する。ただし、権限の不足で断られたら起動せず、`snpa start` を終える（「状態ラベルを変える権限が無いとき」）

### 事前点検の範囲
着手前は、issue の本文とラベルだけで分かることを規則で点検する。指示書の内容の不足や不明点は、sandbox の `spec_analysis` がコードと照らして見つける。着手前の AI による点検は作らない（D35）。

```mermaid
flowchart LR
  R(["ai:ready"]) --> P{"事前点検<br/>（規則）"}
  P -- "stack が無い<br/>spec の行かパスが不正<br/>本文が空" --> H(["needs_human の停止"])
  P -- "依存する issue が open<br/>または取得できない" --> W(["着手せずに待つ"])
  P -- OK --> S["sandbox を起動<br/>コンテナの準備、既存のテストの確認"]
  S --> A{"spec_analysis<br/>（AI）"}
  A -- "内容に不明点あり" --> B(["blocked の停止と回答案"])
  A -- なし --> I["実装のループ"]
```

| 例 | 見つけるところ |
|---|---|
| 本文が空、または `spec:` の後が空 | 事前点検 |
| `spec: ../other/spec.md` | 事前点検 |
| `spec:` のファイルがリポジトリに無い、空 | sandbox の起動直後（`SPEC_INVALID`） |
| 「大きいファイルは拒否する」とあるが、上限が書かれていない | `spec_analysis` |
| 指示書が前提とする API が、コードに無い | `spec_analysis` |

## 終了時の振り分け（handleExit）
sandbox が終わった後、結果を扱う前に `snpa start` が止まった場合は、次の起動で `status.json` を見て、同じ振り分けをする（「再起動時に残っていた結果」）。

`status.json` があるのに読めなければ、下の表によらず、push も再試行もせずに `needs_human` の停止にする（理由と、snpa の版の確認、push していないコミットの扱いを出す。閉じた issue は停止を作らず終える。[contract.md](contract.md)、[D245](decisions/D245-unreadable-status.md)）。

状態の決定: 無応答で止めた → `failed`。`status.json` が `running` 以外 → その state。それ以外 → `stateFromExitCode`。

| state | 処理 |
|---|---|
| succeeded | state `done`、`ai:review`、PR の Draft を外す、PR URL をコメント（失敗したらやり直す。下記） |
| loop_exceeded | `loop_exceeded` の停止（`lastReview` の要約とブランチ） |
| blocked | `blocked` の停止と回答案（下記） |
| cancelled | 作業ブランチを push して `needs_human` の停止（「停止の前の push」） |
| failed | 再試行可能なら `retry_wait`（バックオフ `retryBackoffMs × 2^(retries-1)`、上限 `maxRetries`）。不可なら、作業ブランチを push して `failed` の停止（理由と `cli.log` の場所） |

再試行可否: 無応答なら可（`status.json` があるのに読めない場合を除く）。それ以外は common の `isRetryable`（終了コードが 30 でなく、`status.error.retryable` が `false` でなければ可。不明なら可）。

### 再起動時に残っていた結果
`running` の run の `status.json` が最終の状態（`cancelled` を除く）なら、まだ扱っていない結果なので、sandbox を起動せずに上の表で扱う（[D254](decisions/D254-keep-finished-result.md)）。

- 終了コードは `status.json` の `exitCode` を使う。無応答では打ち切っていないものとする
- sandbox の枠（`concurrency`、`--all` の全体の上限）は使わない
- 人が issue を閉じたか、ラベルを変えていれば、実行中に終わりと重なった場合と同じく扱う
- issue を取得できなければ、`retryBackoffMs` 後にやり直す

例: 質問で終わった直後に強制終了しても、再起動すると同じ質問の `blocked` の停止になる。

### 完了の記録
完了したときの反映（Draft の解除とコメント）は、`state.json` の `completion` にまとめて持つ（`completion.ts`。[D243](decisions/D243-completion-record.md)）。ラベルは最新の値だけに意味があるので、別の `pendingLabel` に持つ。

`done`・`pendingLabel`・`completion` を 1 回で保存してから、ラベルを更新し、用事を Draft の解除、コメントの順に行う。済んだ用事を記録から消し、用事が無くなれば記録も消す。失敗した用事は、次の tick や再起動後にやり直す。

| 用事 | 行う条件 | 取りやめ |
|---|---|---|
| Draft の解除（`ready`） | ラベルを反映済みで、完了した後に `ai:ready` が付け直されていない | する |
| コメント（`comment`） | 条件は無い。ラベルや Draft の解除が失敗しても投稿する | しない |

- 取りやめるのは、`ai:ready` の付け直し、次の run の着手・再開、停止の記録のとき
- `ai:ready` が付いていたら、付いた時刻を `since` と比べ、後に付いたものだけを付け直しとみなす。完了のラベルを付けるときに外した `ai:ready` が、直後の読み取りに残っていても取りやめないため。時刻を取得できなければ、次の tick で決める。取りやめたらログに出す
- 記録は run ごとに最後の 1 件。次の記録ができたら置き換え、前の未投稿のコメントは投稿しない
- 用事を実行している間に記録が置き換わったら（`id` が違う）、新しい記録の用事は消さない
- 投稿の直後、記録から消す前に落ちると同じコメントが 2 件になるが、伝わらないよりよいので許容する
- 停止のコメントはやり直さない（内容は `stops/` にある）。ただし、ラベルを変える権限が無くて終了するときは、コメントだけの記録にして、起動し直した後に投稿する
- 投稿していないコメントがある run のファイルは、保持期間を過ぎても消さない（完了の hook は「完了の hook」）

例: `ai:review` を付けられない間に完了した run は、コメントだけを先に投稿し、`{ "id": "…", "since": "…", "ready": 12 }` が残る。ラベルを付けられた後に、PR #12 の Draft を外して記録を消す。

以前の版の `pendingReady` / `pendingComment` は、読むときに `completion`（`id` は `legacy`。`since` は無いので、`ai:ready` が付いていれば取りやめる）に移し、新しくは書かない。この記録がある版より前に戻すと、残った用事は実行されず、保存で失われる。

### 完了した PR の Draft を外す
`ai:review` を付けた後、`status.pr` の番号の PR の Draft を外す（D55）。設定は無く、いつも行う。REST では外せないので、GraphQL の `markPullRequestReadyForReview` を使う。

```mermaid
flowchart LR
  S([run が完了]) --> L[ai:review を付ける]
  L -- 付けられた --> D{PR は開いていて<br/>Draft か}
  L -- 失敗 --> L2[次の tick でやり直す] --> L
  D -- はい --> R[Draft を外す] --> E([終わり])
  D -- いいえ --> E
  R -- 一時的な失敗 --> R2[次の tick でやり直す] --> D
  R -- 権限の不足 --> W([エラーのログを出して終わり])
```

- まだ外していないことは `completion.ready` に残すので、再起動の後も続ける。通信の失敗、5xx、rate limit、GraphQL の `errors`、PR の状態を読めないときは、次の tick でやり直す
- 権限の不足（rate limit ではない 403、または `errors` の `type` が `FORBIDDEN` / `INSUFFICIENT_SCOPES`）では、PR と必要な権限（Pull requests と Contents の両方に Read and write）をエラーのログに 1 回出してやめる。人が手で外せるので、`snpa start` は終えない
- 外せなくても、run の結果、`ai:review`、完了のコメントは変えない
- 外せないまま、閉じた issue の run が保持期間を過ぎたら、ファイルと一緒にやり直しもやめる（「`runs/` の保持期間」）
- 外し終わる前に `ai:ready` が付け直されたら、取りやめる。次に完了したときに外す。外した後は、Draft に戻さない
- PR の番号を取得できていない run、完了以外で止まった run、人が手で `ai:review` を付けた issue、`snpa run` で作った PR は、対象外

### 完了の hook（`hooks.review`）
run が完了して `ai:review` を付けた後に、利用者のコマンドをホストで実行し、stdin に JSON を渡す（`hooks.ts`。[D193](decisions/D193-review-hook.md)）。レビューの依頼などにつなげるためのもの。設定が無ければ何もしない。`snpa start` だけで、`snpa run` からは呼ばない。

```json
"hooks": {
  "review": { "command": ["/path/to/request-review.sh"], "timeoutMs": 60000 }
}
```

- `command` は必須で、シェルを通さずに起動する。相対パスは、`proposer.command` と同じく、起動した場所から見る
- `timeoutMs` は省略でき、既定は 60000
- `hooks` と `hooks.review` の知らない名前は、起動時にエラーになる
- 設定ファイルにだけ書ける。対象リポジトリや issue からは指定できない

#### 渡す JSON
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

- `pr` は、PR の URL を取得できなかったとき `null`
- 題名、本文、AI の要約は入れない。信用できない文なので、必要なら受け手が GitHub から読む
- `deliveryId` は完了ごとに変わり、やり直しでは変わらない。受け手が重複を見分けるために使う

#### 呼ぶとき
```mermaid
flowchart LR
  S([run が完了]) --> L[ai:review を付ける]
  L -- 失敗の間は待つ --> L
  L -- 付けられた --> D[Draft を外す]
  D -- 一時的な失敗の間は待つ --> D
  D -- 外せた<br/>権限の不足でやめた<br/>PR の番号が無い --> R[コマンドを実行]
  R -- 終了コード 0 --> E([終わり])
  R -- 0 以外、時間切れ、起動できない --> C{maxRetries 回<br/>やり直した?}
  C -- いいえ --> W[retryBackoffMs から<br/>倍々に待つ] --> R
  C -- はい --> G([エラーのログを出して終わり])
```

- 呼ばないもの: 人が手で `ai:review` を付けた issue、質問や失敗で止まった run、hook を設定する前に完了した run
- 権限の不足で Draft を外せなかったときは、Draft のまま呼ぶ。後から人が手で外しても、もう一度は呼ばない。Draft の PR を扱わない受け手は、GitHub から PR の状態を確かめて対処する
- 未完了の呼び出しは `state.json` の `reviewHook` に残し、再起動の後も続ける。失敗の回数と次の時刻も引き継ぐ
- コマンドの成功を記録する前に `snpa start` が落ちると、同じ `deliveryId` で 2 回呼ぶことがある。漏れるよりよいので許容する。受け手は `deliveryId` で重複を見分ける
- 失敗しても、run の結果、`ai:review`、完了のコメントは変えない
- 設定から `hooks.review` を消して起動し直すと、残っている呼び出しは取りやめてログに残す
- 呼び終わる前に issue が閉じても続ける。未完了の呼び出しがある run のファイルは、保持期間を過ぎても、成功するか、やり直しを使い切るまで消さない。ただし、Draft の解除を待っている分は、保持期間を過ぎたら解除のやり直しと一緒にやめて、runId と `deliveryId` をログに残す

#### `ai:ready` を付け直したとき
前の完了の呼び出しがまだ成功していなければ、取りやめて、runId と `deliveryId` をログに残す。

- 未実行の分と、やり直し待ちの分は、以後呼ばない（再起動の後も）
- 実行中のコマンドは止めず、終了か時間切れまで動かす。失敗してもやり直さない。実行中に `snpa start` を終了して止めた分も、やり直さない
- 次の完了は、新しい `deliveryId` で別に扱う。前のコマンドが実行中でも呼ぶ
- 付け直しに気づくのは、次の run の着手のときか、呼ぶ直前（付いた時刻が完了より後かを確かめる）

#### 実行のしかた
- `tick` はコマンドを起動するだけで、終わるのを待たない。ほかの run の処理は止まらない。結果は後の `tick` で記録する
- コマンドは別のプロセスグループで動かす。時間切れと `snpa start` の終了では、起動した子プロセスもまとめて止める。終了で止めた分は回数に数えず、次の起動でやり直す
- 環境変数は、`snpa start` のものから、次の名前を除いて渡す: `GITHUB_TOKEN`、`GH_TOKEN`、`GITHUB_ENTERPRISE_TOKEN`、`GH_ENTERPRISE_TOKEN`、`CLAUDE_CODE_OAUTH_TOKEN`、`ANTHROPIC_API_KEY`、`ANTHROPIC_AUTH_TOKEN`、一緒に動かすプロジェクトの `auth.*Env` に指定した変数
- 除くのは名前だけで、値は比べない。hook 用の認証は別の名前で渡せる。snpa と同じトークンを別の名前で置くと、hook に渡る
- 標準出力と標準エラーは、認証情報が混ざることがあるので、読まずに捨てる。ログに出すのは runId、`deliveryId`、終了コードか時間切れ（起動できなければ、そのこと）だけ。原因を調べるときは、コマンドの側でファイルに残す

#### レビューを頼むスクリプトの例
PR にコメントしてレビューを頼む例。`jq` と `gh` を使う。トークンは `REVIEW_GITHUB_TOKEN` のように別の名前で渡す。この例は、本物の GitHub では動かして確かめていない。

```bash
#!/usr/bin/env bash
set -euo pipefail
input=$(cat)
delivery=$(jq -r .deliveryId <<<"$input")
url=$(jq -r '.pr.url // empty' <<<"$input")
[ -n "$url" ] || exit 0

export GH_TOKEN="$REVIEW_GITHUB_TOKEN"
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

GHES では、`GH_TOKEN` の代わりに `GH_ENTERPRISE_TOKEN` に設定する。

### 再試行の起動に失敗したとき（startDueRetries）
issue の取得（`getIssue`）に失敗したら、何も決めずに `retryBackoffMs` 後にやり直す。`retries` に数えず（間隔も伸びない）、`state.json` も変えないので、GitHub につながらない間が長くても停止にはならない。

`syncBranch`、起動（`launch`）のどちらかに失敗したら、これも 1 回の再試行として `retries` に数え、同じバックオフで `retry_wait` に戻す。`retries` が `maxRetries` に達していれば、作業ブランチを push して `needs_human` の停止にする。`recover()` で拾った run と、着手時・回答の適用後の起動も同じ。`out/sandbox.pid` を書けないのも起動の失敗で、起動した sandbox を止め、終わったのを確かめてから数える。1 件の失敗で他の run の処理は止めない。

着手時のワークスペースの準備（clone、fetch、作業ブランチの push など）に失敗したら、`ai:ready` のまま、同じ回数と間隔（`maxRetries`、`retryBackoffMs`）でやり直す。使い切ったら `needs_human` の停止にする。git の時間切れだけは、やり直さずに停止にする（「git の時間の上限」）。回数はメモリにだけ持ち、再起動するか `ai:ready` を外すと 0 に戻る。

GitHub の rate limit に達したら、応答が示す時刻（`retry-after` か `x-ratelimit-reset`。無ければ 1 分後、最長で 1 時間後）まで、オーケストレーターは API の要求を送らない。その間の tick はエラーをログに残して終わり、実行中の sandbox は動き続ける。待った後は次の tick から続く。sandbox が PR を作るときの要求は対象外。

## 無応答検知（ProcessRunner）
- `monitorIntervalMs`（既定 1 秒）ごとに `out/status.json` と `out/events.jsonl` の mtime を見て、最終更新から `stallTimeoutMs`（既定 5 分）経過で SIGTERM、`killGraceMs`（既定 10 秒）後に SIGKILL。
- 前の確認からの間が、`monitorIntervalMs` より 30 秒以上長く空いていたら、そこから数え直す。スリープから戻った直後に、動いている run を止めないため。
- `state.json` に `running` を保存する前に、前回の `status.json` を `status.prev.json` へ退避する（前回の最終状態を、今回の結果と取り違えないため）。
- 起動した子プロセスの PID を `out/sandbox.pid` に書き、終わったら消す。オーケストレーターが強制終了されて残った sandbox を、次の起動で止めるために使う（「再起動復旧」）。書けなければ、見失って二重に起動しないよう、その sandbox に SIGTERM を送り（`killGraceMs` 後に SIGKILL）、起動の失敗として扱う（[D246](decisions/D246-lost-run.md)）。
- 子プロセスの stdout/stderr は `out/cli.log` に追記。環境変数 `SNPA_RUN_ID` を渡す。

## 停止と回答
形式と規則は [human-loop.md](human-loop.md)。ここでは実装の入口だけを示す。

- **ブロッカーと回答案**（`stopBlocked`）: 停止を記録してから、回答案を作る列に積む（「回答案の作成」）。作れなくても、`spec:` が外を指していても `blocked` のまま残し、人が回答できるようにする。`round + 1 > maxProposalRounds` なら `proposal_round_limit` を記録し、回答案を作らない
- **検証**（`replies.ts` の `judgeReplies`）: 停止・回答・処理結果から「適用する 1 件」と「却下するものと理由」を返す。古い `resume` があれば、反映コミットがリモートにあるかを `findRemoteReplyCommit` で確かめてから判定する。副作用は無い。`snpa reply`（`src/reply.ts`）も書き込む前に同じ `checkReply` を使う
- **適用**（`processReplies`）:
  1. `blocked` の `resume` なら、前回の途中で残ったものを捨て（`discardReplyLeftovers`）、`syncBranch` の後、`Reply-Key: <停止の uid>/<replyId>` のコミットを探す。無ければ仕様に `renderSpecAddendum`（`## 確定事項（Issue #N / 承認: X）`。英語の環境では `## Decisions (Issue #N / Approved by: X)`）を追記し、`Approved-by:` / `AI-Proposed: true` / `Reply-Key:` を付けてコミット・push する。それ以外の `resume` は `syncBranch` だけ
  2. `state.json` を 1 回で更新する（確定点）
  3. `receipts/` と `closed.json` を書き、ラベルを更新して起動する
- **反映の失敗**: 間隔を空けて `maxRetries` 回までやり直し、上限に達したら後始末をして却下する（`giveUpReply`）
- **閉じた issue**: `resume` の適用前に確認し、閉じていれば停止を `issue_closed` で閉じる（`closeForIssue`）

### 回答案の作成
回答案は `tick` の外で、プロジェクトごとに 1 件ずつ作る（[D242](decisions/D242-draft-outside-tick.md)）。`tick` は停止を記録したら列に積んで先に進むので、作成中も、ほかの run の終了の処理、人の停止の指示、再試行、回答の適用、着手は進む。

```mermaid
sequenceDiagram
  participant T as tick
  participant Q as 回答案の列
  participant P as proposer
  T->>Q: 停止を記録して積む
  T->>T: ほかの run の処理を続ける
  Q->>Q: 停止が未解決かを uid で確かめる
  Q->>P: draft_started を記録して起動
  P-->>Q: 回答案
  Q->>Q: もう一度確かめる
  Q->>Q: stops/<stopId>.draft.json に書く
```

- 作る直前と書く直前に、その停止がまだ未解決かを `uid` で確かめる。回答の適用などで解決していれば、作らない、書かない。回答案より先に届いた回答は、そのまま適用する
- 同じ停止は 2 回積まない（起動時の確認と重なるため）
- `draft_started` の `expiresAt` は、作り始めた時から数える。順番待ちの間は、イベントを記録しない
- proposer は別のプロセスグループで動かし、`proposer.timeoutMs` を過ぎたら子プロセスごと止める
- 列はメモリ上だけに持つ。`snpa start` の終了で中断した分と順番待ちの分は、次の起動で作り直す

## GitHub の要求の時間の上限
オーケストレーターの GitHub への要求は、1 回ごとに 30 秒で打ち切る（応答の本文を読み終えるまで。複数ページの一覧は、ページごと）。打ち切りは、ほかの取得の失敗と同じに扱い、次の tick などでやり直す。書き込みをその場で送り直すことはしない。打ち切っても、GitHub 側では書き込みが済んでいることがある。sandbox の要求は、この上限とは別。

## git の時間の上限
オーケストレーターが動かす git（clone / fetch / push など）は、1 回 10 分で打ち切る（`GIT_TIMEOUT_MS`）。停止の前の push だけは 1 分。パスワードなどの入力も求めず、聞かれたらその場で失敗させる。`tick` は run を順に処理するので、1 つの git が止まると、ほかの run の終了の処理・再試行・回答の反映・着手もすべて止まる。

```mermaid
sequenceDiagram
  participant O as オーケストレーター
  participant G as git（別のプロセスグループ）
  participant S as ssh / credential helper
  O->>G: 起動（GIT_TERMINAL_PROMPT=0、端末なし）
  G->>S: リモートへ接続
  Note over S: 応答が無い
  O->>G: 10 分で SIGTERM（グループ全体）
  G-->>O: 終了（作りかけの clone は git が消す）
  Note over O: 2 秒たっても残っていれば SIGKILL
  O->>O: 「git fetch が 600 秒以内に終わりませんでした」で失敗
```

| 場面 | 起きること |
|---|---|
| 着手時の clone や fetch が、リモートの応答を待ち続ける | 10 分で打ち切り、やり直さずに `ai:needs-human`（「ワークスペースの準備に失敗しました: git clone が 600 秒以内に終わりませんでした」）。作りかけの clone は残さないので、`ai:ready` を付け直せば clone からやり直す |
| 再試行の前の fetch が止まる | 起動の失敗として数え、間隔を空けてやり直す（「再試行の起動に失敗したとき」） |
| 回答を反映する push が止まる | 反映の失敗として、`maxRetries` 回までやり直す（「停止と回答」） |
| credential helper が無く、git がユーザー名を聞こうとする | 待たずに失敗する（`terminal prompts disabled`）。SSH の鍵のパスフレーズや、接続先の確認も同じ |

- 入力を求めない設定は、起動前の点検（`--check`）と同じ（`GIT_TERMINAL_PROMPT=0`、`SSH_ASKPASS=false`、`SSH_ASKPASS_REQUIRE=force`）。点検を通った認証なら、run の途中でも入力を求められない。点検の上限は、人が結果を待つので 30 秒
- git は別のプロセスグループで動かす。打ち切るときは、git が起動した ssh や credential helper もまとめて止める。端末から切り離されるので、ssh が端末に直接聞くこともない
- 端末の Ctrl-C は git に直接は届かない。オーケストレーターが終了するときに、動いている git を止める（SIGKILL で落とされたときは残り、git が自分で終わるのを待つことになる）
- 10 分は設定で変えられない。clone に 10 分以上かかるリポジトリは、今は扱えない
- sandbox が動かす git（コミット、push）は対象外（[finalize.md](finalize.md)）

## 閉じた issue の片付け（cleanClosed）
`cleanIntervalMs` ごとに、`needsClean` の run の issue を `getIssue` で確かめ、閉じていれば `sandbox.cli` に `clean --output-dir <out>` を付けて実行する（上限 60 秒。過ぎたら SIGTERM、2 秒後に SIGKILL で、子プロセスごと止める）。実行中・再試行待ち・前回の sandbox が残っている run は対象にしない。issue の確認や片付けに失敗したら、次の機会にやり直す。消すものは [container.md](container.md)「片付け」。`runs/` のファイルは、保持期間が過ぎてから消す（次の節）。

## `runs/` の保持期間（removeExpired）
issue が閉じて `runsRetentionDays`（既定 14 日）たった run は、`runs/issue-<N>/` を丸ごと消す（D36）。`cleanClosed` に続けて、同じ間隔で調べる。

```mermaid
flowchart TD
  S["runs/issue-N"] --> A{"実行中・再試行待ち・<br/>前回の sandbox が残っている？"}
  A -- はい --> K([残す])
  A -- いいえ --> B{"state.json が壊れている、<br/>または volume を片付けていない？"}
  B -- はい --> K
  B -- いいえ --> C{"issue が閉じて<br/>14 日たった？"}
  C -- いいえ --> K
  C -- はい --> D["未解決の停止があれば閉じ、<br/>状態ラベルを外す"]
  D --> E{"反映していないラベルやコメント、<br/>未完了の hook がある？"}
  E -- はい --> K
  E -- いいえ --> F["runs/.trash/ に移してから消す"]
```

| 例 | 結果 |
|---|---|
| PR を取り込み、issue が閉じて 14 日たった | 消す |
| 承認待ちのまま 30 日たったが、issue は open | 残す |
| 承認待ちのまま issue を閉じて 14 日たった | 停止を `issue_closed` で閉じ、`ai:blocked` を外してから消す |
| `abort` した、または PR のレビュー待ち（issue は open） | 残す |
| 閉じて 10 日で開き直し、また閉じた | 閉じ直した時刻から 14 日残す |
| `spec:` の行の誤りなどで着手前に止まった（`state.json` が無い） | 閉じて 14 日たったら消す |

- 閉じた時刻は GitHub の `closed_at` を使う。取得できなければ消さない
- 開いている issue は、今閉じても保持期間の分は残る。それまでは確かめ直さず、API の呼び出しを増やさない（再起動すると 1 回ずつ確かめ直す）
- Draft の解除を待っている hook は、未完了に数えない（「完了の hook」）
- 途中で落ちたときの残りは `runs/.trash/` にあり、次の機会に消す
- 壊れた `state.json` は人が直せるように残す。不要なら手で消す
- 消えるもの: 停止と回答の記録、イベントとログ、push できなかったコミット。`blocked` への回答は仕様のコミットに残る
- 消した後に issue を開き直して `ai:ready` を付けると、新しい run になる。リモートに作業ブランチがあれば、その続きから始まる

## 再起動復旧（recover）
`listStates` で全 `state.json` を読み（読めないものは分けて扱い、他の run の復旧を止めない。上記）、`running`（プロセスは失われている）は即時、`retry_wait` は `retryAt` で再試行キューに積む。`waiting_human` と `done` は再開しない。`status` によらず、`lastClosed` と `receipts/` から `closed.json` などの不足を補い、`pendingLabel`、`completion`、`reviewHook` のやり直しを予約する。

ある run の復旧が途中で失敗したら（記録を書けないなど）、ログに残して覚え、`tick` ごとに `state.json` を読み直してやり直す。済むまで、その run の着手、回答の適用、片付けをしない。他の run は進む。

前回のオーケストレーターが強制終了され、sandbox が残っていることがある。`out/sandbox.pid` のプロセスが動いていて、コマンドラインにその run の `request.json` のパスがあれば（PID の使い回しと区別するため）、SIGTERM を送り、`killGraceMs` を過ぎたら SIGKILL する。消えるまで、その run の再開・着手・回答の適用をしない。確かめられないとき（`ps` が無いなど）も起動せず、ログに残して tick ごとにやり直す。同じ `runsRoot` を使う別の `snpa start` が動いている間は、ここまで進まない（下記）。

最後の停止が未解決なら、`status` が `running` / `retry_wait` でも再開せず、停止の記録を続ける（`continueStop`）。順序は [human-loop.md](human-loop.md)「再起動時の復旧」。

## runsRoot の占有と持ち主
`snpa start` は `recover` より前に次を確かめ、当てはまれば、`runsRoot` の場所、相手、直し方を示して終了コード 1 で終わる（`src/orchestrator/runs-root.ts`、D52）。相手の run、記録、sandbox には触らない。`runsRoot` に書き込めないときは、場所と権限を確かめるように示して終わる。

| 順 | 起動しない条件 | `--check` |
|---|---|---|
| 1 | 同じ `runsRoot` を使う `snpa start` が動いている。動いているかを確かめられないときも含む | 注意 |
| 2 | `runsRoot` が別のリポジトリのもの。持ち主の記録が壊れているときも含む | NG |

**動いているかの見分け方**。起動するときに `<runsRoot>/.snpa-start-<乱数>.json` に PID とプロセスの起動した時刻を書き、終わるときに消す。

- 自分の記録を書いてから他の記録を調べるので、同時に起動しても両方は通らない。両方が止まることはある
- PID と起動した時刻の両方が合うプロセスがあれば、動いているとする。起動した時刻は、Linux では `/proc` の値と `boot_id`、ほかでは `ps`（秒単位）で調べる。強制終了や電源断で残った記録は、次の起動で消す
- 記録が壊れているか、知らない形なら、動いているかを確かめられないものとして扱う。消さずに、記録の場所と消し方を示す。記録は丸ごと書いてから名前を付けるので、強制終了では壊れない
- 同じマシン、同じ PID 名前空間の中でだけ検出する。共有ディスクを複数のマシンやコンテナから使う場合は、検出できない

**持ち主**。`<runsRoot>/snpa-owner.json` に `apiBase` / `owner` / `name` を書く。

- 無ければ起動時に書き、あれば書き換えない。`runsRetentionDays` では消えない。`--check` は読むだけ
- 3 つがすべて同じなら同じリポジトリ。大文字と小文字、`apiBase` の末尾の `/` は区別しない。`cloneUrl` は比べない
- 記録が無い `runsRoot` は、各 run の `out/request.json` の `github` で判断する。別のリポジトリの run が 1 件でもあれば起動しない。分からない run は、今の設定のものとみなす。`apiBase` が無ければ `owner` と `name` だけを比べる
- リポジトリの名前変更や移管の後は、`snpa start` を止めて、人がこのファイルを書き換える。記録がまだ無く、以前の名前の run で止まったときは、人がこのファイルを作る。名前変更と、別のリポジトリの混在は見分けられないので、自動では作らない

## 設定（`Config`）
`request.json` にそのまま渡す項目（`repo.owner` / `repo.name` / `repo.apiBase` / `defaultStack` / `maxLoops`）は、契約（`RunRequest`）の定義で検証する。合わなければ、起動時も `--check` でも 2 で終わる。

直下と、`repo`、`sandbox`、`proposer`、`hooks`、`hooks.review`、`labels`、`git` の知らない項目はエラーにする（書き間違いを黙って捨てて、既定値で動かさないため）。起動時も `--check` でも、項目の場所（例: `repo.baseBrnach`）と、そこに書ける項目の一覧を示して 2 で終わる。書かれた値は出さない。`auth` の知らない項目もエラーだが、項目名も出さない（値をキーに書いた場合に備える）。

| キー | 既定 | 説明 |
|---|---|---|
| `repo.owner` / `repo.name` | 必須 | 空文字は不可 |
| `repo.cloneUrl` | 必須 | URL またはローカルパス |
| `repo.baseBranch` | `main` | 作業ブランチの起点（request.git.baseBranch）。空文字は不可 |
| `repo.apiBase` | `https://api.github.com` | GHES 用。URL で書く（`https://` などから） |
| `runsRoot` | 必須（`--all` では `<プロジェクト>/runs`） | 相対パスは起動した場所から見て、絶対パスに直す。`--all` では相対パスを書けない |
| `runsRetentionDays` | 14 | issue が閉じてから `runs/issue-<N>/` を消すまでの日数。`null` なら消さない |
| `sandbox.cli` | `["snpa"]` | sandbox CLI の起動コマンド。先頭が `snpa` なら、PATH からは探さず、動いている `snpa` 自身を `node` の実体で起動する（`start.ts` の `withSelf`）。shim を挟まないので SIGTERM が届く。引数を足すなら `["snpa", "--stacks-dir", "/path"]`。オーケストレーターが `run --request <path>` と `clean --output-dir <dir>` を付ける。どちらかだけ設定を忘れることがないよう、場所だけを書く |
| `sandbox.command` / `sandbox.cleanCommand` | — | 廃止。残っていれば起動時にエラー |
| `sandbox.cleanIntervalMs` | 600000 | 片付けと、保持期間が過ぎた run を調べる間隔 |
| `sandbox.stallTimeoutMs` / `killGraceMs` / `monitorIntervalMs` | 300000 / 10000 / 1000 | |
| `proposer.command` / `timeoutMs` | （`snpa start` では必須）/ 300000 | stdin JSON → stdout JSON 配列。同梱のものは `["snpa", "propose", "claude"]`。先頭の `snpa` は `sandbox.cli` と同じ扱い（下記「差し替え可能なポート」） |
| `hooks.review.command` / `timeoutMs` | なし / 60000 | 完了して `ai:review` を付けた後に呼ぶコマンド（「完了の hook」） |
| `auth.githubTokenEnv` / `claudeOauthTokenEnv` / `anthropicApiKeyEnv` | なし | このプロジェクトで使う認証情報の入った環境変数の名前。Claude の 2 つは片方だけ（「認証情報」） |
| `labels.*` | `ai:ready` 等 | |
| `concurrency` | 3 | 同時実行数。`--all` では、`--max-runs` の合計の上限も効く |
| `pollIntervalMs` | 30000 | |
| `defaultStack` | なし | 空文字は不可。使わないなら項目ごと省く |
| `maxLoops` | 5 | request.maxLoops。1〜50 |
| `maxRetries` / `retryBackoffMs` | 2 / 60000 | |
| `maxProposalRounds` | 3 | |
| `approvers` | — | 廃止。残っていれば起動時にエラー |
| `git.userName` / `userEmail` | `agent-orchestrator` / `agent-orchestrator@localhost` | 仕様コミットと、sandbox が積むコミットの作者（環境変数で自動的に渡す） |

例: `packages/orchestrator/config.example.yaml`。起動の前に `--check` で点検できる（「起動前の点検」）

## 差し替え可能なポート（`ports.ts`）
- `Tracker`: `listByLabel` / `getIssue` / `addComment` / `setLabels` / `labeledAt`。実装は `GitHubTracker`（REST。github.com の実 API で確認済み、GHES は未確認）。一覧系（`listByLabel` / `labeledAt` のイベント）は Link ヘッダーの `rel="next"` を辿って全ページ取得する。イベントは古い順なので、1 ページ目だけでは最後に付いた時刻を取れない。100 ページを超えたとき、または API と別オリジンの URL を指されたときは例外にする（トークンを外に送らない）
- `Proposer`: `propose({ issue, blockers, specText }) → BlockerProposal[]`。実装は `CommandProposer`（外部コマンド）。
  - 同梱のコマンドは `snpa propose claude`。ホストの `claude -p` で回答案を作る。`command` の相対パスは、起動した場所から見る
    - 認証は、ホストの `claude` のログイン状態や環境変数。`CLAUDE_CODE_OAUTH_TOKEN` があれば `ANTHROPIC_API_KEY` は渡さない（D16）
    - 出力の形は JSON Schema で指定する（質問ごとのキーを必須にし、ほかのキーは禁止）
    - CLI の場所は `--claude-bin <パス>`（既定 `claude`）
  - Copilot CLI で作る `snpa propose copilot` は削除した（D250）。呼ぶと、替え方を示して失敗する。`proposer.command` に残っていると、`snpa start` は起動せずに 2 で終わり、`--check` は NG にする。`claude` に替えるか、自作のコマンドを指定する
  - `command` は、`--check` を付けて呼ばれたら、AI を呼ばずに動かせるかだけを確かめ、動かせるなら 0 で終わる（起動前の点検で使う。stdin は空）。同梱のコマンドは、CLI の `--version` を実行する
  - 共通の引数: `--model <名前>`（任意）、`--timeout-ms <ms>`（既定 240000。`proposer.timeoutMs` より短くする。先に外側で止めると CLI のプロセスが残る）
  - issue と仕様の本文は信頼できない入力なので、ツール・MCP・ユーザー設定を使わせず、空の一時ディレクトリで動かし、オーケストレーター用の GitHub のトークンと、同じ値（8 文字以上）の別の変数を環境変数から除く。`COPILOT_GITHUB_TOKEN` も除く
  - AI には、質問の順に振ったキー（`q1`、`q2`…）を入力の `key` で渡し、`{"proposals": {"q1": {"answer", "rationale"}}}` の形で返させる。質問の ID には長さの上限が無いので、キーに使わない（D202）。コマンドの stdout は、キーを ID に戻した `{blockerId, answer, rationale}` の配列。妥当な案を出せないブロッカーは `answer` を空にし、人が埋める
  - 次の出力は不正とする: JSON でない、形が違う、回答案の抜け、未知のキー。同じキーの重複は、Claude が解析済みの値を返すので調べられず、スキーマで防ぐ
  - 不正なら、AI を 1 回だけ呼び直す。Claude CLI が `subtype: error_max_structured_output_retries` を返した場合も、終了コードによらず同じ。起動の失敗、そのほかの CLI のエラー、時間切れでは呼び直さない。2 回を合わせて `--timeout-ms` に収める
  - 呼び直したことと理由は `snpa propose` の stderr に出す。2 回目も駄目なら、stderr の内容が `snpa start` の `failed to draft answers` のログに入る。呼び直して成功した場合は、`snpa start` のログには残らない
  - 未確認: 質問ごとのキーを決めたスキーマを本物の Claude CLI がどこまで守るか、`error_max_structured_output_retries` の実際の名前と終了コード
- `SandboxRunner`: `start(req) → RunHandle`、`stopOrphan(outputDir)`、`clean(outputDir)`。実装は `ProcessRunner`。

## テスト
- `test/unit.test.ts`: 仕様への追記、`approvers` のエラー、issue 本文の解釈、spec パスの検証、GitHubTracker（モック fetch、ページング含む）
- e2e は実 git（bare リポジトリ）・実プロセス・`fake-sandbox.ts`・`FakeTracker`/`FakeProposer` で動かす。共通処理は `test/helpers.ts`、ファイルごとに並列に実行する
  - `test/e2e.test.ts`（本体は `test/e2e-cases.ts`。各テストの終わりに、sandbox の出力が契約どおりかも確かめる）: 正常系、main 以外の baseBranch、ループ番号の引き継ぎ、再試行、無応答、依存、spec 不足、spec パスの外部参照、同時実行数
  - `test/recovery.e2e.test.ts`: 止めた run が再起動で再開しないこと、完了時のラベルとコメントの伝え直し、終了結果を保存できない場合、再試行の起動失敗、再試行を待つ間の `ai:needs-human` と issue のクローズ、壊れた `state.json`
  - `test/human-loop.e2e.test.ts`: 停止ごとの `resume` / `abort`、不正な回答、適用の途中で落ちた場合、ラベルの更新漏れ、壊れた停止、仕切り直し、`instructions`、反映の失敗の上限、反映済みの回答の訂正、停止の記録の途中で落ちた場合、閉じた issue、`ai:ready` が付いた時刻
  - `test/shutdown.e2e.test.ts`: `snpa start` を別プロセスで動かし、SIGINT / SIGTERM / SIGHUP / SIGKILL で止めてすぐ再起動しても sandbox が同時に 2 つ動かないこと。ラベルの更新を待つ間に shutdown されたら起動しないこと。残った sandbox の停止
- `test/herdr.e2e.test.ts`: `snpa start` を別プロセスで動かし、偽の herdr に伝える状態、呼ばない条件、コマンドの失敗や無応答、環境変数
- `test/hook.e2e.test.ts` / `test/hook-start.e2e.test.ts` / `test/hook-config.test.ts`: 完了の hook の呼び出し、やり直し、取りやめ、終了、環境変数、設定と `--check`
- `test/clean.e2e.test.ts` / `test/retention.e2e.test.ts`: 閉じた issue の volume の片付けと、`runs/` の保持期間。SIGTERM を無視する `clean` の打ち切り
- `test/draft-queue.e2e.test.ts` / `test/draft-shutdown.e2e.test.ts`: 回答案を `tick` の外で作ることと、終了で proposer を子プロセスごと止めること
- `test/check.test.ts`: 起動前の点検（モック fetch、偽の sandbox CLI、`snpa start --check` の実プロセス）。`test/start.test.ts`: `snpa` の置き換え
- `test/replies.test.ts`（回答の検証）、`test/git.test.ts`（反映コミットの検索と後始末、応答しないリモートの打ち切り）、`test/process-group.test.ts`（SIGHUP で止めるか、後始末をする側に任せるか）、`test/reply-script.test.ts`（`snpa reply`。制御文字を端末に出さないことも）
- `test/real/e2e.test.ts`: `e2e.test.ts` と同じ本体を、本物の sandbox CLI で動かす（`pnpm test:real`。Docker が必要。[contract-test.md](contract-test.md)）
- 偽 CLI は issue タイトルの `[ok|loop|blocked|blocked_empty|cancelled|slow_stop|flaky|crash|fatal|fatal10|stall|hang|loop_blocked|loop_crash|gate|blocked_gate]` で挙動を切り替える
- `test/proposer.test.ts`: 回答案を作るコマンド（偽の `claude`。出力の検証と作り直し、異常終了、タイムアウト、トークンを渡さないこと、一時ディレクトリが残らないこと）。`test/copilot-removed.test.ts`: 消した `snpa propose copilot` の案内
