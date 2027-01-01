# コンテナ実行と依存パッケージの置き場所

sandbox CLI が、1 つの run（= issue）のために Docker コンテナをどう用意し、依存パッケージをどこに置くかの設計。
決定の一覧は [decisions.md](decisions.md)（D10, D11, D16〜D22, D25, D32）、CLI 全体の仕様は [cli-spec.md](cli-spec.md)。

> **状態**: コンテナの起動・停止、依存のインストール、volume の片付け（#14）と、`spec_analysis`（#15）、再開（#16）、実装のループ（#17）、finalize（#18）まで実装済み。

## 依存パッケージの考え方

### 3 つの役割
`node_modules` や `vendor` は、ロックファイルをもとに、キャッシュを使って**パッケージマネージャー自身が**組み立てる。sandbox CLI は置き場所を用意し、スタックの `setup` に書かれたコマンドをコンテナ内で実行するだけで、独自の組み立てはしない。

```mermaid
flowchart LR
  L["ロックファイル<br/>（設計図）<br/>どの版を使うか"] --> PM["パッケージマネージャー<br/>pnpm install / composer install"]
  REG[("レジストリ<br/>npm / Packagist")] -- "キャッシュに無いものだけ<br/>ダウンロード" --> C[("共通キャッシュ<br/>（部品倉庫）")]
  C --> PM
  PM --> N["node_modules / vendor<br/>（完成品）"]
  N --> CODE["テストや実装から使う"]
```

| | 役割 | 置き場所 | 共有の範囲 | 消す時期 |
|---|---|---|---|---|
| ロックファイル | 使う版を決める設計図 | リポジトリ（git） | — | — |
| 共通キャッシュ | ダウンロード済みパッケージの倉庫 | 共通キャッシュ volume | リポジトリ × スタック | 自動では消さない |
| `node_modules` / `vendor` | コードから読まれる完成品 | 専用 volume | run（= issue）だけ | issue のクローズ（`snpa clean`） |

キャッシュは速くするためだけのもの。空でも結果は同じで、ダウンロードが増えて遅くなるだけ。

### 何が共有され、何が分かれるか

```mermaid
flowchart TB
  subgraph RA["リポジトリ A（スタック node-pnpm）"]
    CA[("共通キャッシュ A<br/>react 18, react 19, zod 4 …")]
    A1["issue-1 の node_modules<br/>react 18"]
    A2["issue-2 の node_modules<br/>react 19"]
    CA --> A1
    CA --> A2
  end
  subgraph RB["リポジトリ B（スタック node-pnpm）"]
    CB[("共通キャッシュ B")]
    B1["issue-1 の node_modules"]
    CB --> B1
  end
```

- **issue どうしで依存は混ざらない**。issue-2 の AI が react を 19 に上げても、issue-1 の `node_modules` は変わらない。
- **必要な版が違ってもキャッシュは共有できる**。版ごとに別々に保存され、各 issue は自分のロックファイルにある版だけを取り出す。
- **リポジトリやスタックが違えばキャッシュも別**。リポジトリは clone の `origin` の URL で見分ける。
- **スタックは名前だけで見分ける**。利用者のスタックで同名の同梱のものを上書きすると（[cli-spec.md](cli-spec.md)「置き場所」）、共通キャッシュは同梱のものと共有される。派生イメージは元のイメージごとに別になり、`image`・`setup`・`env` などが変われば `setup` もやり直すので、古い依存のままでは動かない。キャッシュも分けたいときは、別の名前にする。

### なぜこの分け方か
共通キャッシュには、それを使うすべてのコンテナが書き込める。ある issue の AI や、そこで入れた悪意のあるパッケージがキャッシュを書き換えると、別の issue がそれをインストールするおそれがある。パッケージマネージャーの検査は破損には効くが、検査用の情報も同じキャッシュにあれば、意図的な改ざんは防ぎきれないと考える。

| キャッシュの範囲 | 速さ | 改ざんの影響 |
|---|---|---|
| 全 issue 共通 | 2 回目以降は速い | すべてのリポジトリの issue |
| **リポジトリ × スタック（採用）** | リポジトリごとの最初の 1 回だけ遅い | 同じリポジトリで同じスタックの issue |
| issue ごと | 毎回、初回が遅い | その issue だけ |

信頼できない人が書いた issue を処理するなら、issue ごとのほうが安全。今は切り替える設定を持たない。

### `setup` を実行するか省くか

```mermaid
flowchart TD
  S([コンテナ起動]) --> V{"専用 volume を<br/>新しく作った？"}
  V -- はい --> I[setup を実行]
  V -- いいえ --> H{"前回の成功時と<br/>ハッシュが同じ？"}
  H -- はい --> K["省略<br/>（専用 volume の中身をそのまま使う）"]
  H -- いいえ --> I
  I -- 成功 --> W[ハッシュを記録] --> G([フェーズへ])
  I -- 失敗 --> F([SETUP_FAILED<br/>次回やり直す])
  K --> G
```

ハッシュは、`lockfiles` の内容・`setup`・`env`・イメージ・`depDirs` の展開結果から作り、`out/setup-hash` に置く。`lockfiles` を書かなければ毎回 `setup` を実行する。

専用 volume（依存と `HOME`）が 1 つでも無ければ、**作る前に** `out/setup-hash` を消す。volume を `snpa clean` で消しても手で消しても、空の volume に前の記録が使われることは無い。作り直してから `setup` が終わるまでの間に失敗や強制終了があっても、次の起動で `setup` を実行する。共通キャッシュだけを作り直したときは、依存は残っているので消さない。

作業ツリーの書きかけを退避したり捨てたりしたときも、`setup` が作ったファイルが消えたかもしれないので、`out/setup-hash` を消す。`ai:ready` の付け直しでは、オーケストレーターが準備の前に消す（[orchestrator.md](orchestrator.md)「着手」）。

具体例:

| 場面 | 起きること |
|---|---|
| 1. リポジトリで最初の issue | すべてダウンロードして共通キャッシュに入れ、`node_modules` を作る |
| 2. 同じリポジトリの別の issue | 共通キャッシュから取り出し、自分用の `node_modules` を作る |
| 3. 1 の issue を再開 | ロックファイルが同じなら `setup` を省く |
| 4. 実行中に AI が `pnpm add` | その issue のロックファイルと `node_modules` だけが変わる。ロックファイルの変更は PR に入る。次の起動でハッシュが変わるので `setup` をやり直す |

### スタックでの書き方
```yaml
# Node.js（pnpm）
setup:
  - mkdir -p ~/.local/bin && corepack enable --install-directory ~/.local/bin pnpm
  - pnpm install --frozen-lockfile
depDirs: ["node_modules", "packages/*/node_modules"]
lockfiles: ["pnpm-lock.yaml"]
allowHosts: ["registry.npmjs.org"]
env: { npm_config_store_dir: /cache/pnpm }
```
```yaml
# PHP（Composer）
setup: ["composer install"]
depDirs: ["vendor"]
lockfiles: ["composer.lock"]
allowHosts: ["repo.packagist.org", "packagist.org", "api.github.com", "codeload.github.com"]
env: { COMPOSER_CACHE_DIR: /cache/composer }
```
キャッシュの場所はツールごとに違うので、`env` で `/cache` の下を指定する。指定しないと `HOME`（run 専用）に置かれ、issue の間で共有されない。
`setup` や `test` がリポジトリによって違うときは、`~/.snpa/stacks/my-app` のようにリポジトリ用のスタックを作り（[cli-spec.md](cli-spec.md)「置き場所」）、`defaultStack` か `stack:` ラベルで選ぶ。同梱のスタックと一部だけが違うなら、`extends` で継承し、違う項目だけを書く（[cli-spec.md](cli-spec.md)「継承」）。

### PHP の版と拡張
同梱の `php-composer` は公式の `composer:2` を使う。PHP の版は選べず、イメージの更新で上がる。版を固定したいときや拡張が要るときは、イメージを自分でビルドし、継承したスタックの `image` に書く。公式の `php:<版>-cli` には git、unzip、Composer が無いので、足す。

```dockerfile
FROM php:8.4-cli-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends git unzip && rm -rf /var/lib/apt/lists/*
COPY --from=composer:2 /usr/bin/composer /usr/local/bin/composer
RUN docker-php-ext-install pdo_mysql
```
```yaml
# docker build -t my-php:8.4 . の後に、~/.snpa/stacks/my-php/stack.yaml
extends: php-composer
image: my-php:8.4
```
手元にあるイメージは、レジストリから取得せずにそのまま使う。

#### CakePHP + PostgreSQL のサンプル
CakePHP 5 に必須の `intl` と、PostgreSQL につなぐ `pdo_pgsql` は `composer:2` に無い。この 2 つを足した PHP 8.4 のイメージと、`php-composer` を継承して `postgres:16-alpine` のサービス（[services.md](services.md)）を足すスタックを、[examples/stacks/php-cakephp-postgres](../examples/stacks/php-cakephp-postgres) に置いている。写して使う（snpa のリポジトリの直下で）。

```bash
docker build -t my-cakephp:8.4 examples/stacks/php-cakephp-postgres
mkdir -p ~/.snpa/stacks
cp -R examples/stacks/php-cakephp-postgres ~/.snpa/stacks/
snpa stacks validate php-cakephp-postgres
```

PHP の版や拡張が違うときは、写した先の `Dockerfile` と `stack.yaml` の `image` を変える。

前提は、CakePHP 5 の `cakephp/app` のひな形に沿っていること。

| 前提 | 違うとき |
|---|---|
| `composer.json` の `scripts` に `test` と `cs-check` がある | `cs-check` が無ければ、`stack.yaml` の `lint` の行を消す |
| `test` 接続が `DATABASE_TEST_URL` を読む | 読むように直すか、読む変数の名前を `env` に書く。指定が効かないと、ひな形は SQLite を使う。URL の `?encoding=utf8&cacheMetadata=false` は残す（ひな形の `utf8mb4` は PostgreSQL に無く、テーブル定義のキャッシュは DB を空に戻しても残る） |
| `config/app_local.php` を、`composer install` の後の `App\Console\Installer::postInstall` が作る | `setup` で用意する（下の例） |
| `tests/bootstrap.php` で `Migrator` を動かす | `test` にマイグレーションを含める（例: `bin/cake migrations migrate -c test && composer test`） |

```yaml
# config/app_local.php を作るスクリプトが無いとき。setup は丸ごと置き換わるので、composer install も書く
setup:
  - composer install
  - test -f config/app_local.php || cp config/app_local.example.php config/app_local.php
```

`pnpm test:stacks` が、このサンプルをビルドし、小さなアプリで `setup`、テスト、lint、依存の追加を確かめる。本物の Claude での run は未確認。

## コンテナの構成

```mermaid
flowchart LR
  subgraph Host["ホスト"]
    CLI["sandbox CLI"]
    W["runs/issue-1/work<br/>（clone）"]
    G["runs/issue-1/work/.git"]
    O["runs/issue-1/out<br/>（マウントしない）"]
  end
  subgraph Vol["Docker volume"]
    D[("依存<br/>run 専用")]
    H[("HOME<br/>run 専用")]
    C[("共通キャッシュ<br/>リポジトリ × スタック")]
  end
  subgraph Con["コンテナ（ホストの UID）"]
    CW["/work"]
    CG["/work/.git"]
    CD["/work/node_modules"]
    CH["/home/agent"]
    CC["/cache"]
  end
  W -- 読み書き --> CW
  G -- "読み取り専用" --> CG
  D --> CD
  H --> CH
  C --> CC
  CLI -- "docker exec" --> Con
  CLI -- "status / events" --> O
  CLI -- "commit / push" --> G
```

| 項目 | 内容 |
|---|---|
| イメージ | スタックの `image` に、版を固定した Claude CLI を足した派生イメージを自動で作る（D19）。元のイメージには bash と curl が必要。元のイメージが手元にあれば、更新は確かめない。`~/.local/bin` を PATH の末尾に足すので、`setup` で入れたコマンドはそこに置く。イメージにある同名のコマンドが先に使われる |
| ユーザー | ホストの UID:GID（D20）。CLI を root で動かすとエラーにする |
| 権限 | `--cap-drop ALL`、`--security-opt no-new-privileges`。Docker のソケットは渡さない |
| メモリとプロセス数 | 上限を付ける（下記「コンテナの上限」） |
| Claude の認証情報 | 選んだ 1 つだけを、中継用コンテナに標準入力で渡す（D25、[impl-loop.md](impl-loop.md)「認証情報の中継」）。作業用コンテナには仮の値だけを渡す |
| ネットワーク | run 専用の、外に出られないネットワークに作業用コンテナを置く。外へは、中継用コンテナと、許可した宛先だけにつなぐ出口コンテナを通す（[egress.md](egress.md)） |
| 依存の volume | `depDirs` の 1 か所につき 1 つ。`*` は起動時にホスト側で展開する。末尾はまだ無くてもよいが、親が無いものは対象外。リンクには重ねない |
| 実行中に増えたパッケージ | その依存は clone 側に置かれ、次の起動から volume になる |

### コンテナの上限
AI が書いたコードやテストが暴走しても、ホストと、同時に動いている他の run を巻き込まないようにする（#117）。

| コンテナ | メモリ | プロセス数（スレッドを含む） | 変え方 |
|---|---|---|---|
| 作業用 | 4g | 2048 | `stack.yaml` の `limits` |
| 付随サービス（1 つごと） | 2g | 512 | `services.<名前>.limits` |
| 中継・出口 | 256m | 128 | 変えられない（CLI の決まったプログラムだけが動く） |

既定値は、Docker に 8 GB ほどを割り当てたマシンで決めた。マシンやリポジトリに合わせて、利用者のスタックで変える。同梱のスタックは、同じ名前で継承すればよい。

```yaml
# ~/.snpa/stacks/node-pnpm/stack.yaml
extends: node-pnpm
limits: { memory: 8g, pids: 4096 }
```

- swap は使わせない。上限に達しても遅いまま動き続けるより、早く失敗させる
- 達したときは、失敗したコマンドの出力の末尾（`SETUP_FAILED` やテストの結果にも入る）と `SERVICE_FAILED` の理由に、上限と、上げるための項目を書く
- サービスが強制終了（137）されたのに、Docker にメモリ不足の記録が無ければ、「上限に達した可能性があります」と書く。記録が遅れるか、残らないことがあるため
- コマンドが成功していれば、途中で達したことは知らせない。cgroup v1 の Docker では、上限は効くが、作業用コンテナの説明は付かない。プロセス数を使い切ったままで、回数を読むコマンドも起動できないときは、`docker stats` で数えて判断する
- 上限は 1 つのコンテナごと。複数の run が同時に上限の近くまで使うと、合計が Docker に割り当てたメモリを超えることがある。オーケストレーターの `concurrency` と合わせて決める

### Claude の認証（D16）
オーケストレーターを起動する環境に、どちらかの環境変数を設定する。

`snpa start` のプロジェクトごとに認証情報を分けるときは、設定の `auth.claudeOauthTokenEnv` か `auth.anthropicApiKeyEnv` に、値の入った別の環境変数の名前を書く。指定したプロジェクトの sandbox には、その値だけを上の表の名前で渡し、共通の 2 つは渡さない（[orchestrator.md](orchestrator.md)「認証情報」）。

| | `CLAUDE_CODE_OAUTH_TOKEN` | `ANTHROPIC_API_KEY` |
|---|---|---|
| 作り方 | `claude setup-token`（ブラウザーで承認。表示されるだけで保存はされない） | Claude Console |
| 料金 | サブスクリプションの範囲（Pro / Max / Ultra / Team / Enterprise） | 従量課金 |
| 止まる条件 | 利用枠を使い切ると、回復するまで失敗する。普段の Claude の利用と枠を分け合う | 残高か上限額に達する |
| 期限 | 1 年 | Console の設定による |
| 漏れたとき | 上限額を付けられず、期限まで長い | 用途専用のキーなら、上限額で被害を抑えられ、そのキーだけを失効できる |

- 両方あれば `CLAUDE_CODE_OAUTH_TOKEN` を使う。両方渡すと Claude CLI は API キーを使うので、選んだものだけを中継に渡す。回答案を作る `snpa propose claude` も同じ順で選ぶ
- 回答案を Copilot CLI で作る場合（`snpa propose copilot`）の認証はこれとは別で、ホストの Copilot の認証を使う（[orchestrator.md](orchestrator.md)「Copilot CLI の認証とモデル」）。sandbox の中で動かすのは Claude だけなので、上の設定はその場合も要る
- トークンは本人の契約の範囲で使う。他の人の依頼を肩代わりする使い方や、チームでの使い回しはしない（公式の利用条件を参照）。そのような運用には API キーを使う
- `--bare` はトークンを読まないので使えない。リポジトリの hooks や設定を効かせないための方法は、下記「Claude の起動」
- トークンが有効かどうかを、利用枠を使わずに確かめる公開された方法は無い。`snpa doctor` は有無だけを見る

### Claude の起動
対象リポジトリのファイルも、`setup` で動く依存パッケージのスクリプトも信用しない。何もしないと、次の経路で通信先を変えられたり、コマンドを実行されたりする。Claude と GitHub の本物の認証情報は作業用コンテナに無いので盗まれない。例外は `registries` のレジストリのトークンと `composerAuth` の認証情報で、作業用コンテナの中のプログラムが読める（[registries.md](registries.md)、[D105](decisions/D105-composer-auth.md) の「残るリスク」）。分析やレビューの結果を変えられるのを防ぐため、次の対策をとる。

```mermaid
flowchart LR
  R["リポジトリの<br/>.claude/settings.json"] -->|"env で通信先を変更<br/>apiKeyHelper でコマンド実行"| C["Claude CLI<br/>（仮の値だけを持つ）"]
  H["HOME の<br/>~/.claude/settings.json"] -->|同じ| C
  F["HOME の<br/>~/.local/bin/claude"] -->|偽物が代わりに動く| C
  P["指示書やコードに<br/>書かれた指示"] -->|"/proc/self/environ などを読ませる"| C
```

| 対策 | 防ぐもの |
|---|---|
| `/usr/local/bin/claude` を絶対パスで呼ぶ | `HOME` に置かれた偽の `claude` |
| CLI が起動する `sh` と、コンテナの主プロセスの `sleep` も絶対パス（`/bin/sh`、`/bin/sleep`）で呼ぶ | `HOME` に置かれた偽の `sh` が、テストの終了コードや Claude の結果を偽ること。偽の `sleep` が、再起動のたびに動き続けること |
| `~/.local/bin` は PATH の末尾に足す | `sh -c` の中で呼ぶ `mktemp` や `node` など、イメージにあるコマンドの差し替え |
| 毎回、空の `CLAUDE_CONFIG_DIR` を作って使う | `HOME` の設定 |
| `--setting-sources ""` | リポジトリの設定。**`--safe-mode` だけでは、`env` と `apiKeyHelper` が効いてしまう** |
| `--safe-mode`、`--strict-mcp-config` | リポジトリの hooks、`CLAUDE.md`、MCP サーバーなど |
| `--tools Read,Grep,Glob`（仕様分析とレビュー） | ファイルの変更とコマンドの実行 |
| `--permission-mode dontAsk`（仕様分析とレビュー） | 作業ディレクトリの外の読み取り（外を指すリンクを含む）。`bypassPermissions` では外も読める |
| `--disallowedTools "Read(//proc/**)"`（仕様分析とレビュー） | `/proc` の読み取り。上の設定でも拒否されるが、念のため明示する |

test_impl と prod_impl では、`--tools` に `Edit,Write,Bash` を足し、`--permission-mode bypassPermissions` で動かす。コンテナの中では制限しない（D25、[impl-loop.md](impl-loop.md)「Claude に渡す権限」）。

2026-12-27 に、Claude CLI 2.1.358 と偽の API を使い、ネットワークを切ったコンテナで、これらが効くことを確かめた。`CLAUDE_VERSION` を上げるときは確かめ直す。中継の本文の検査で断られないことも確かめる（[egress.md](egress.md)）。

### 名前の付け方
runId（`issue-1`）はリポジトリが違うと重なる。1 台で複数のオーケストレーターを動かすと、依存が混ざったり、相手のコンテナを消したりするため、`outputDir` の絶対パスのハッシュを識別子にする。

| もの | 名前 |
|---|---|
| 作業用 / 中継用 / 出口コンテナ | `snpa-<runId>-<run の識別子>` / `snpa-proxy-<run の識別子>` / `snpa-egress-<run の識別子>` |
| サービスのコンテナ | `snpa-svc-<run の識別子>-<サービス名>` |
| ネットワーク | `snpa-net-<run の識別子>` |
| 依存 / HOME | `snpa-deps-<run の識別子>-<depDir のハッシュ>` / `snpa-home-<run の識別子>` |
| 共通キャッシュ | `snpa-cache-<スタック>-<リポジトリとスタックのハッシュ>` |

run のものには `snpa.run=<run の識別子>` のラベルを付け、後始末の対象を探すのに使う。共通キャッシュには付けない。
`runsRoot` を移すと識別子が変わり、依存は作り直しになる（前の volume は残る）。

## `.git` を読み取り専用にする理由（D21）
オーケストレーターと CLI は、ホスト側で `work/` に対して git を実行する。`.git` に書き込めると、コンテナ内の AI が次の経路でコンテナの外に出られる。

```mermaid
sequenceDiagram
  participant AI as コンテナ内の AI
  participant G as work/.git
  participant H as ホストの git
  AI->>G: hooks/pre-push にコマンドを書く
  H->>G: git push
  G-->>H: hook を実行
  Note over H: ホストの権限で実行され、<br/>GitHub のトークンも読まれうる
```

- `.git` を読み取り専用で重ねる。hooks と config への書き込みも、`.git` の差し替えも失敗する
- 念のため、オーケストレーターの git には `core.hooksPath=/dev/null` と `core.fsmonitor=false` を付ける
- `.git/config` はコンテナから読める。URL に埋め込まれた認証情報などがあれば `CREDENTIAL_IN_CLONE` で止める（D11）

このため、**コンテナ内の AI はコミットできない**。フェーズごとに、CLI がホスト側でコミットする（[impl-loop.md](impl-loop.md)「ホスト側のコミット」）。そのとき、作業ツリーの中に別の `.git` が作られていないか調べ、あれば失敗にする。hooks を無効にする設定も付ける。

## 実行の流れ
1. スタック定義を読み、clone を調べる
2. 同じ run のコンテナが残っていれば消す（CLI が SIGKILL された場合）
3. 派生イメージを用意する（無ければ作る）
4. volume を用意し、root の使い捨てコンテナで所有者を合わせる（作った直後の volume は root のもの）
5. run 専用のネットワークを作り、作業用・中継用・出口コンテナを同時に起動する
6. 必要なら `setup` を実行する。`services` があれば、その後に起動する（[services.md](services.md)）
7. 各フェーズを `docker exec` で実行する（[impl-loop.md](impl-loop.md)）
8. 成功・失敗・中断のどれでも、コンテナとネットワークを消す
9. 中断でなければ、コミットを push し、Draft PR を用意する。レビューの前にも、コンテナを動かしたまま同じことをする（[finalize.md](finalize.md)）

### 起動時の時間の上限
CLI は、止まったままの操作を自分で打ち切る。heartbeat は進み具合と無関係に約 30 秒ごとに進むので、オーケストレーターの無応答検知は、止まった `setup` やイメージの取得には働かない。上限が無いと、issue は `ai:running` のまま残る。

```mermaid
flowchart LR
  P["イメージの取得<br/>（スタック、サービス、中継）"] -- 30 分 --> X([DOCKER_FAILED])
  B[派生イメージの作成] -- 30 分 --> X
  H[中継用・出口コンテナの起動] -- 15 秒で作り直し、次は 30 秒 --> Y([PROXY_FAILED])
  S["setup のコマンド 1 つ"] -- 30 分 --> Z([SETUP_FAILED])
  V["サービスの ready"] -- 120 秒 --> W([SERVICE_FAILED])
```

| 場面 | 起きること |
|---|---|
| `pnpm install` がレジストリの応答を待ち続ける | 30 分で打ち切り、`SETUP_FAILED`。「setup が 1800 秒以内に終わりませんでした」と、コマンドと出力の末尾を出す。コンテナを消すので、中のプロセスも止まる |
| イメージの取得が途中で進まなくなる | 30 分で `docker pull` を止め、`DOCKER_FAILED` |

- どれも再試行する失敗。回数はオーケストレーターの上限で止まる
- 中継用と出口のコンテナは、15 秒で準備ができなければ、捨てて 1 回だけ作り直す。CI で、ほかのコンテナは普通に動いているのに、出口の 1 つだけが何も出力しないまま止まったことがあるため（止まる理由は未確認。手元で 163 回起動しても再現しなかった）。作り直したことと、それでも止まったときの失敗には、進んだところ（`started` = 起動した、`configured` = 設定を受け取った）とコンテナの状態を書く
- `setup` の上限は、ループの中の `setup` やテストと同じ（[impl-loop.md](impl-loop.md)）。打ち切ったら `out/setup-hash` は書かないので、次回やり直す
- 上限は取得と作成のそれぞれに付く。イメージが複数あれば、1 つごとに 30 分
- Docker の短い操作（volume やネットワークの作成、コンテナの起動と削除）には上限が無い。Docker 自体が応答しないと、CLI も止まる

| エラー | 再試行 | 意味 |
|---|---|---|
| `STACK_INVALID` | しない | スタック定義が無いか不正 |
| `WORKDIR_INVALID` / `CREDENTIAL_IN_CLONE` / `DEP_DIR_INVALID` | しない | clone をコンテナで使えない |
| `ROOT_USER` | しない | CLI を root で動かしている |
| `DOCKER_UNAVAILABLE` / `DOCKER_FAILED` | する | Docker の操作に失敗した（イメージの取得・作成と、その時間切れを含む） |
| `DOCKER_UNSUPPORTED` | しない | Docker が 28.0 より古く、外への通信を制限できない |
| `PROXY_FAILED` | する | 中継用か出口コンテナが起動しないか、実行中に止まった。実行中のコマンドは打ち切る |
| `SETUP_FAILED` | する | `setup` のコマンドが失敗したか、30 分以内に終わらなかった |
| `SERVICE_FAILED` | する | サービスが起動しないか、CLI のテストの間に落ちた（[services.md](services.md)「失敗したとき」） |

## 残るリスク
- 許可した宛先を通して、対象のコードを外に送れる場合がある（[egress.md](egress.md)「残るリスク」）。Claude の認証情報は中継用コンテナにしか無いので送れない
- 共通キャッシュは、同じリポジトリで同じスタックの別の issue から改ざんされうる。`node-pnpm` では、パッケージだけでなく、実行される pnpm 本体（`/cache/corepack`）も入っている。書き換えられると、別の issue の `setup` やテストで、そのままそのコードが動く。動くのはその issue の作業用コンテナの中で、ホストと、Claude と GitHub の認証情報には届かないが、コードの改ざんやテスト結果の偽装はできる。`registries` を使うスタックでは、作業用コンテナにあるレジストリのトークンは例外で、書き換えられたコードに読まれうる（[registries.md](registries.md)）。`composerAuth` の認証情報も同じ（[D105](decisions/D105-composer-auth.md)）。疑わしいときは、共通キャッシュの volume（`snpa-cache-…`）を消せば、次の run で作り直される
- run の実行中は、作業用コンテナの中のプログラムが、中継を通して Claude の利用枠を使える
- AI が書いたコード（テストや `package.json` のスクリプトなど）を、**ホスト側で実行してはいけない**
- 使わなくなった共通キャッシュ・派生イメージと、`runs/` を先に消してしまった run の volume は、手で消す必要がある（`docker volume ls --filter label=snpa.kind`）

## 片付け

```mermaid
flowchart LR
  T["オーケストレーター<br/>10 分ごと"] --> Q{"起動したことがあり、<br/>まだ片付けていない run？"}
  Q -- はい --> C{"issue は<br/>閉じている？"}
  C -- はい --> X["snpa clean --output-dir …"]
  X -- 成功 --> D([片付け済みと記録])
  X -- 失敗 --> R([次の機会にやり直す])
  C -- いいえ --> K([残す])
```

- `snpa clean --output-dir <dir>` は、その run のコンテナ（サービスとそのデータを含む）、ネットワーク、専用 volume（依存、`HOME`）を消す。runId はリポジトリが違うと重なるので、`outputDir` で指定する
- 共通キャッシュ、派生イメージ、`runs/` のファイルは消さない。オーケストレーターの run は、issue が閉じて 14 日たつとオーケストレーターが消す（[orchestrator.md](orchestrator.md)「`runs/` の保持期間」）
- 直近 2 分以内に heartbeat があれば、実行中とみなして消さない
- 片付けた後に issue を開き直しても、`setup` をやり直して続けられる。Claude のセッションは、もともと保存していない（`--no-session-persistence`）

## 参考
- https://code.claude.com/docs/en/devcontainer （root での制約、自動更新の停止、資格情報の注意）
- https://code.claude.com/docs/en/setup （インストール方法、対応 OS）
- https://code.claude.com/docs/en/authentication （長期トークン、認証情報の優先順位）
- https://code.claude.com/docs/en/legal-and-compliance （認証方法ごとの利用条件）
