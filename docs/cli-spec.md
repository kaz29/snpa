# sandbox CLI（snpa）仕様

> **状態: 実装済み**。契約は [contract.md](contract.md)、残作業は [issue の一覧](https://github.com/kaz29/snpa/issues)。

## 位置づけ
1 issue 分の開発フローを、Docker コンテナ内の Claude CLI（headless）で実行する CLI。オーケストレーターからも人の手でも起動できる。
実装場所は `packages/sandbox`。新規に作る（[decisions.md](decisions.md) の D15）。

## 実装状況
`run --request` の入出力・heartbeat・中断・終了処理と、コンテナの用意（依存のインストールまで）、`spec_analysis`、実装のループは実装済み。再開（`resume`）では回答を渡して分析し直すか、ループの途中なら分析を省く。不明点があれば `blocked`（40）で終わる。無ければテスト・実装・レビューを繰り返し、上限なら `loop_exceeded`（20）。中断のほかは、どの終わり方でもコミットを push する。Draft PR は、実装がテストを通ったところで開く。承認されたら本文にレビューの結果を書き、`succeeded`（0）で終わる（[finalize.md](finalize.md)）。

- `bin/snpa.mjs`: 入口。どのディレクトリからでも起動できる
- `src/cli.ts`: 引数と request の検証、シグナルの受け取り
- `src/run.ts`（`executeRun`）: 実行の枠。status / events / heartbeat / 終了コードを一手に書く
- `src/flow.ts`: フローの型。フェーズの実装は `FlowContext`（`phase` / `update` / `emit` / `signal`）だけを通して報告し、結果を返すか `RunFailure` を投げる
- `src/redact.ts`: 秘密情報の除去
- `src/stack.ts`: スタック定義のスキーマと読み込み（`stacks list` / `stacks validate` / `stacks show`）。同梱のスタックは、配布物では `snpa.mjs` の隣の `stacks/`、リポジトリの中では直下の `stacks/`
- `src/doctor.ts`: 前提の点検
- `src/issue.ts`: `run --issue` の指示書を、issue の本文から用意する
- `src/prepare.ts`: `run --spec` と `run --issue` の準備（前提の確認、専用の clone、指示書のコミット、`request.json`）
- `src/status.ts`: `status.json` と実行中のイベントの人向けの表示と、実行中かどうかの判定
- `src/container-flow.ts`: コンテナを用意してフローを実行し、最後に消す
- `src/spec-analysis.ts`: 仕様分析のプロンプト、結果の形、指示書の読み込み。`src/claude.ts`: コンテナ内の Claude の起動と、失敗の分類
- `src/impl-loop.ts`: テスト → 実装 → レビューの繰り返しと、テストの実行。`src/impl-prompts.ts`: そのプロンプトと結果の形。`src/findings.ts`: レビューの指摘の保存と判定
- `src/proxy.ts`: 中継用コンテナの起動。`src/proxy-server.mjs`: その中で動く本体
- `src/egress.ts`: 出口コンテナの起動。`src/egress-server.mjs`: その中で動く本体。起動の共通部分は `src/helper-container.ts`
- `src/work-tree.ts`: ホスト側の git の操作（書きかけの退避、コミット、指示書の保護）
- `src/container.ts`: コンテナと volume の操作、`setup`。`src/image.ts`: 派生イメージ。`src/clean.ts`: 片付け。`src/workspace.ts`: clone の検査と `depDirs` の展開。`src/docker.ts`: `docker` コマンドの実行

人が使う `snpa` コマンドは `packages/cli` にあり（`npm install -g @snpa/cli` で入る）、この CLI とオーケストレーター（`snpa start` / `reply` / `propose`）を束ねる（D41）。下のコマンドは、引数をそのまま `src/cli.ts` の `main` に渡す。

オーケストレーターの `sandbox.cli` は、`snpa start` で起動するなら書かなくてよい。動いている `snpa` 自身を、`node` の実体と絶対パスで起動する。別の CLI を使うときは絶対パスで書く。Volta の shim の `node` を挟むと SIGTERM が届かず、CLI が残る。`node` と CLI の絶対パスは `snpa doctor` で分かる。`snpa start` 自身を shim 経由で起動したときも同じで、`snpa start --check` と起動時のログが、代わりに使うコマンドを示す。

## コマンド

| コマンド | 用途 |
|---|---|
| `run --request <request.json>` | オーケストレーター用。`RunRequest` を検証して実行 |
| `run --issue <番号> --stack <name> [--max-loops N]` | 人用（実装済み）。issue の本文を指示書にする。ほかは `run --spec` と同じ |
| `run --spec <path> --stack <name> [--max-loops N]` | 人用（実装済み）。専用の clone を用意し、内部で request を組み立てて、`run --request` と同じ処理を通る。もう一度実行すると続きから動く。ほかの引数と動きは [human-cli.md](human-cli.md) |
| `status <dir>` | run の状態を人向けに表示する（実装済み）。`outputDir` か、その親を指定する。読めれば run の状態によらず 0、読めなければ 30。[human-cli.md](human-cli.md)「表示」 |
| `stacks list` / `stacks validate [name]` | スタック定義の一覧・検証（実装済み）。利用者のものと同梱のものを、出所を付けて表示する。`--stacks-dir <dir>` で利用者の置き場を変えられる（`run` と `doctor` も同じ）。[置き場所](#置き場所) |
| `stacks show <name>` | 継承後のスタック定義を、項目ごとの出所を付けて表示する（実装済み）。[継承](#継承extends) |
| `clean --output-dir <dir>` | run のコンテナと専用 volume を消す（実装済み）。共通キャッシュは残す。成功と「何も無い」は 0、実行中や Docker の失敗は 10、引数の誤りは 30。`--stacks-dir` は受け取って無視する（`sandbox.cli` に書くと `run` と同じく付くため）。[container.md](container.md)「片付け」 |
| `doctor [--stack <name>]` | 前提の点検（実装済み）。Node.js（Volta などの shim を経由していないか）、ユーザー、git とコミットする人の名前、Docker、Claude と GitHub の認証、ディスク、スタック定義。何も変更しない。NG が 1 つでもあれば 30。API キーはモデルの一覧の取得で確かめる（料金はかからない）。トークンは有無だけを見る |

## フロー（固定）

```mermaid
flowchart LR
  A[spec_analysis] -->|不明点あり| B([blocked 40])
  A --> T[test_impl] --> P[prod_impl] -->|push + Draft PR| R[review]
  R -->|approve| F[finalize: push + PR の本文] --> OK([succeeded 0])
  R -->|changes_requested かつ loop < max| T
  R -->|changes_requested かつ loop = max| L([loop_exceeded 20])
```

- **spec_analysis**: 指示書とコードを読み、不明点があれば `blockers[]`（id, kind, question, evidence, impact, options）を出して `blocked`（40）で終了。再開時の扱いは下記「再開（resume）」。
- **実装のループ**の詳細は [impl-loop.md](impl-loop.md)。
- **test_impl → prod_impl**: TDD。テスト実行結果は `tests_ran` イベント。
- **review**: 実装とは**別セッション**の Claude で行う。`review_result` イベントと `status.lastReview` を出す。
- **ループ**: `request.loopStart` から数える（1 以上なら、そのループをやり直す）。`changes_requested` かつ `loop < maxLoops` なら再実装。上限で `loop_exceeded`（20）、`lastReview` に未解消の指摘数と要約を入れる。
- **途中の Draft PR**: 実装がテストと lint を通ったら、レビューの前にホスト側プロセスで push し、Draft PR を開く → `pushed` / `pr_created`。
- **finalize**: ホスト側プロセスで push し、PR の本文にレビューの結果を書く。PR が無ければ作る。

### spec_analysis の詳細

```mermaid
flowchart LR
  S["指示書を読む<br/>（ホスト側）"] -->|workdir の外・空・無い| X([SPEC_INVALID 30])
  S --> C["コンテナ内の Claude<br/>（読むだけ）"] --> V{結果の検証}
  V -->|不明点あり| B([blocked 40])
  V -->|不明点なし| N([次のフェーズ])
  V -->|形が不正・id が重複| I([CLAUDE_OUTPUT_INVALID 10])
```

- Claude に渡すのは、issue の番号（あれば）と題名、指示書の本文、スタックの `conventions`。リポジトリの `CLAUDE.md` は自動では読み込まれず、材料として読めるだけ
- モデルは指定せず、Claude CLI の既定に任せる。使ったモデル、ターン数、API 料金に換算した額を `log` イベントに残す
- 再開では `resolutions`（回答）と `instructions`（人の指示）も渡す

| エラー | 再試行 | 意味 |
|---|---|---|
| `AUTH_MISSING` | しない | 認証情報の環境変数が無い |
| `SPEC_INVALID` | しない | 指示書が無い、空、コミットされていない、または workdir の外を指している（リンクを含む） |
| `SPEC_NOT_APPLIED` | しない | 承認済みの回答が作業ブランチの仕様に無い（「再開（resume）」） |
| `CLAUDE_USAGE_LIMIT` | しない | サブスクリプションの利用枠切れ。数分後の自動再試行では直らないことが多いので、人に渡す |
| `CLAUDE_AUTH_FAILED` | しない | トークンか API キーが無効（401 / 403） |
| `CLAUDE_REQUEST_REJECTED` | しない | 残高や上限額の不足、使えないモデルなど（408 と 429 を除く、その他の 4xx） |
| `CLAUDE_TIMEOUT` | する | 20 分以内に終わらない |
| `CLAUDE_OUTPUT_INVALID` | する | 結果が決まった形になっていない |
| `CLAUDE_FAILED` | する | 混雑、一時的な制限、異常終了など |

分類には、Claude CLI の JSON 出力の `api_error` と `api_error_status` を使う。文言では判定しない。

### 再開（resume）
回答を仕様に追記してコミットし、`loopStart` を決めるのはオーケストレーター（[human-loop.md](human-loop.md)、[contract.md](contract.md)）。CLI は渡された値に従う。

```mermaid
flowchart TD
  S([起動]) --> C{"回答のコミットが<br/>HEAD の履歴にある？"}
  C -- "ある・回答なし" --> L{loopStart}
  C -- 無い --> T{"回答の文面が<br/>仕様に残っている？"}
  T -- はい --> W[警告を出す] --> L
  T -- いいえ --> X([SPEC_NOT_APPLIED 30])
  L -- 0 --> A["spec_analysis<br/>（回答と指示を渡す）"]
  L -- 1 以上 --> I["分析を省き、<br/>そのループからやり直す"]
  A -- 不明点あり --> B([blocked 40])
  A -- 不明点なし --> I2[実装のループへ]
```

具体例:

| 場面 | `loopStart` | 起きること |
|---|---|---|
| 1. 仕様分析が `max-size` を質問し、人が「最大 50」と回答 | 0 | 回答を渡して分析し直す。`max-size` は聞き直さず、残りの不明点が無ければ実装へ進む |
| 2. 1 の回答から新しい疑問が出て、Claude がまた `max-size` という id を使った | 0 | CLI が `max-size-2` に変えて `blocked` にする |
| 3. ループ 2 の途中で落ち、自動で再試行 | 2 | 分析を省き、ループ 2 からやり直す |
| 4. ループの上限で止まり、人が `resume` で回答 | 0 | 指示（`instructions`）を渡して分析からやり直す |
| 5. 人がブランチを rebase し、回答のコミットの SHA が変わった | — | 文面が仕様に残っていれば、警告だけで続ける |

- **ループの途中で分析を省く理由**: 書きかけの実装を見て新しい質問が出ると、再試行のたびに人を待たせるため。ループ中に見つかった不明点は、実装のフェーズが `blocked` にする
- **`loop.current`**: 実装のループに入ったら 1 以上にする。0 のまま落ちると、次の起動で分析からやり直す
- **`SPEC_NOT_APPLIED` からの戻し方**: 反映のコミットを取り込むか、回答の文面を仕様に書き戻してから再開する。履歴にあれば文面は調べないので、人が後から仕様を書き直してもよい
- **id を付け替える理由**: id は run 内で一意で、回答との対応付けに使う。エラーにすると、分析のやり直しで利用枠を無駄に使う

**分かっている制限**: 再開後の分析は、新しい不明点を見落とすことがある。2026-12-27 に、小さなサンプルで 5 件の不明点のうち 4 件だけに回答を渡し、本物の Claude（`claude-sonnet-5-6`）で試したところ、残りの 1 件を質問したのは 3 回中 2 回だった（回答済みの聞き直しは無し）。分析を通っても不明点が無いとは限らないので、実装のフェーズでも、決まっていないことに気づいたら推測で進めずに `blocked` にする。

## 契約との対応

| フロー上の出来事 | status | events | 終了コード |
|---|---|---|---|
| 起動 | `state=running, phase=null`（最初のフェーズが始まるまで） | `run_started` | — |
| フェーズ開始/終了 | `phase` 更新 | `phase_started` / `phase_finished` | — |
| テスト実行 | — | `tests_ran` | — |
| レビュー | `lastReview`, `loop.current` | `review_result` | — |
| 不明点 | `state=blocked, blockers[]` | `blocked` | 40 |
| 仕様修正コミット（CLI が行う場合） | `headSha` | `spec_commit` | — |
| push / PR | `pushedSha`, `pr` | `pushed`, `pr_created` | — |
| 完了 | `state=succeeded` | `run_finished` | 0 |
| ループ上限 | `state=loop_exceeded` | `run_finished` | 20 |
| 一時的失敗 | `state=failed, error.retryable=true` | `error`, `run_finished` | 10 |
| 致命的失敗 | `state=failed, error.retryable=false` | `error`, `run_finished` | 30 |
| SIGTERM | `state=cancelled` | `run_finished` | 130 |

## スタック定義 `<置き場>/<name>/stack.yaml`

```yaml
image: ghcr.io/example/node22:latest
setup: ["pnpm install --frozen-lockfile"]
test: "pnpm test"
lint: "pnpm lint"
depDirs: ["node_modules", "packages/*/node_modules"]  # 専用 volume を重ねるディレクトリ
lockfiles: ["pnpm-lock.yaml"]        # 変わったら setup をやり直す
allowHosts: ["registry.npmjs.org"]   # コンテナから通信してよい宛先
registries:                          # 認証が要る npm レジストリ（省略可）
  - { scope: "@my-org", host: npm.pkg.github.com, tokenEnv: MY_NPM_TOKEN }
composerAuth:                        # Composer の認証（省略可）
  - { type: github, tokenEnv: MY_COMPOSER_GITHUB_TOKEN }
  - { type: http-basic, host: repo.example.com, usernameEnv: MY_COMPOSER_USER, passwordEnv: MY_COMPOSER_PASSWORD }
  - { type: bearer, host: packages.example.com, tokenEnv: MY_COMPOSER_TOKEN }
env: { npm_config_store_dir: /cache/pnpm }  # コンテナ全体に渡す環境変数
limits: { memory: 4g, pids: 2048 }   # 作業用コンテナの上限（既定値）
services:                            # テストに必要な DB など
  redis: { image: "redis:7-alpine", ready: "redis-cli ping" }
prompts:
  spec_analysis: prompts/spec_analysis.md
  test_impl: prompts/test_impl.md
  prod_impl: prompts/prod_impl.md
  review: prompts/review.md
conventions: conventions.md
reviewPoints: ["セキュリティ", "テストの網羅性", ...]
```
スキーマは `packages/sandbox/src/stack.ts`。

### 同梱のスタック
| 名前 | イメージ | 前提 |
|---|---|---|
| `node-npm` | `node:22-bookworm` | `package-lock.json` があり、`package.json` の `scripts` に `test` と `lint` がある |
| `node-pnpm` | `node:22-bookworm` | `pnpm-lock.yaml` があり、`package.json` の `scripts` に `test` と `lint` がある |
| `php-composer` | `composer:2` | `composer.json` の `scripts` に `test` がある。lint は実行しない。PHP の版と拡張は [container.md](container.md)「PHP の版と拡張」 |

- 前提と違うところは、`extends` で変える（[継承](#継承extends)）。たとえば lint が無ければ `lint: null`。
- 同梱するのは、CI で動かして確かめられるものだけ。`pnpm test:stacks` が、すべての同梱のスタックについて、小さなサンプルの `setup`、テスト、依存の追加を、本物のイメージとレジストリで確かめる。スタックを足すときは `packages/sandbox/test/stacks/<name>/` にサンプルも足す（無いと失敗する）。
- MySQL などが必要なテストは、継承したスタックに `services` を書いて動かす（[services.md](services.md)）。同梱のスタックには無い。
- 写して使うサンプルは [examples/stacks/](../examples/stacks/) に置く。NestJS と Next.js で Prisma を使うための `examples/stacks/nestjs-prisma` と `examples/stacks/nextjs-prisma`（[services.md](services.md)「Prisma を使うサンプル」）と、CakePHP + PostgreSQL 用の `examples/stacks/php-cakephp-postgres` がある。CakePHP のサンプルは、PHP の版と拡張は案件ごとに違い、イメージは利用者がビルドする。イメージが無いと動かない定義なので同梱しない（`stacks list` などには出ない。[D214](decisions/D214-sample-stacks.md)）。使い方は [container.md](container.md)「PHP の版と拡張」。

### 置き場所
同梱のスタック（このリポジトリの `stacks/`）は常に使える。利用者は `~/.snpa/stacks/<name>/` に自分のスタックを足せる。チームで共有するときは、別のリポジトリなどに置いて `--stacks-dir <dir>` で指定する（`~/.snpa/stacks` の代わりにそこを見る）。対象リポジトリには置かない（D18）。

```mermaid
flowchart TD
  N([スタック名]) --> U{"利用者の置き場に<br/>同名がある？"}
  U -- ある --> V{"定義は正しい？"}
  V -- はい --> UU["利用者のものを使う"]
  V -- いいえ --> E["エラー<br/>（同梱に切り替えない）"]
  U -- ない --> B{"同梱にある？"}
  B -- ある --> BB["同梱のものを使う"]
  B -- ない --> X["エラー<br/>（探した場所を表示）"]
```

| 場面 | 起きること |
|---|---|
| 利用者の `my-app` と、同梱の `node-pnpm` がある | どちらも使える |
| 利用者も `node-pnpm` を持っている | 利用者のものを使う。`stacks list` では「利用者（同梱を上書き）」と出る |
| 利用者の `node-pnpm` が不正、または `stack.yaml` が無い | エラー。気づかずに同梱の定義で動くのを防ぐ |
| `~/.snpa/stacks` が無い | 同梱だけを使う |
| `--stacks-dir` で指定した場所が無い | エラー。同梱にある名前でも動かさない |

- どちらを使ったかは、`stacks list`、`stacks validate`、`doctor`、run のログに出る。run のログにはパスも出る。
- `prompts` と `conventions` のファイルは、それを書いた定義のディレクトリから読む。
- 名前を省いた `stacks validate` と `doctor` は、両方の置き場を見る。上書きされて使われない同梱の定義は見ない。

### 継承（`extends`）
同梱のスタックの一部だけを変えたいときは、`extends` に継承元を書き、変える項目だけを書く。

```yaml
# ~/.snpa/stacks/my-app/stack.yaml
extends: node-pnpm
test: pnpm test:unit
lint: null                    # 外す
env: { NODE_OPTIONS: null }   # キーごとに外す
```

```mermaid
flowchart LR
  B["同梱の node-pnpm"] --> M["重ねる"]
  U["利用者の my-app<br/>（書いた項目だけ）"] -- 優先 --> M
  M --> D["省略した項目に<br/>既定値を入れる"] --> V["検証"] --> R([使う定義])
```

| 項目 | 書いたとき | 外し方 |
|---|---|---|
| `image`、`test` | 置き換える | 外せない |
| `lint`、`conventions` | 置き換える | `null` |
| `setup`、`depDirs`、`lockfiles`、`allowHosts`、`registries`、`composerAuth`、`reviewPoints` | **丸ごと置き換える。継承元とは結合しない** | `[]` |
| `env`、`prompts` | キー単位で上書きする | キーの値を `null` |
| `limits` | キー単位で上書きする | キーの値を `null`（既定値に戻る） |
| `services` | サービス名ごとに**丸ごと**置き換える。中の項目は結合しない | サービス名の値を `null` |

- 継承元にできるのは同梱のスタックだけで、1 段だけ。利用者が同名のスタックを持っていても、`extends` は同梱のものを指す。そのため、利用者の `node-pnpm` に `extends: node-pnpm` と書ける。
- `allowHosts` に宛先を 1 つ足すときは、継承元の宛先も書き写す。書かないと、継承元の宛先には通信できなくなる。
- YAML では、値を書かない `lint:` も `null` になり、外したことになる。`null` を使えるのは `extends` があるときだけ。
- `prompts` と `conventions` のファイルは、継承した値なら継承元のディレクトリから、自分で書いた値なら自分のディレクトリから読む。

継承後の定義は `snpa stacks show <name>` で確かめる。出力は YAML で、各項目の出所をコメントで付ける（利用者 / 継承元 / 既定値 / 外したもの。同梱のスタックなら同梱）。ほかの場所に写して使うときは、`prompts` と `conventions` のファイルも写す。定義が不正なら 30。

```yaml
# my-app: 利用者（node-pnpm を継承） /home/me/.snpa/stacks/my-app
# 継承元: 同梱 /opt/snpa/stacks/node-pnpm
image: node:22-bookworm # 継承元
test: pnpm test:unit # 利用者
# lint: 利用者が外した
env:
  CI: "true" # 継承元
  # NODE_OPTIONS: 利用者が外した
```
（一部を省略）

### 項目

- 必須は `image` と `test`（`extends` があれば省略できる）。知らない項目はエラーにする。
- スタック名は英数字で始まり、`[A-Za-z0-9._-]` だけを使える。
- `depDirs` は clone からの相対パス、`prompts` と `conventions` はスタックのディレクトリからの相対パス。`.` と `..` は使えない。
- `depDirs` の `*` は途中の階層だけに使える（`**` は不可）。
- `lockfiles` を省略すると、毎回 `setup` を実行する。
- `allowHosts` はホスト名だけ。通せるのは HTTPS の 443 番だけで、省略すると Claude の API 以外には通信できない（[egress.md](egress.md)）。
- `registries` は `scope`、`host`、`tokenEnv`（すべて必須）。`host` は `allowHosts` に書かなくてよい。詳しくは [registries.md](registries.md)。
- `composerAuth` は `type`（`github`、`http-basic`、`bearer`）ごとに、`tokenEnv`（`github`）、`host`・`usernameEnv`・`passwordEnv`（`http-basic`）、`host`・`tokenEnv`（`bearer`）が必須。`type: github` は 1 つだけで、同じ `host` は 2 回書けない。`github.com` とそのサブドメインは `host` に書けない。宛先は `allowHosts` に書かなくてよい。詳しくは [D105](decisions/D105-composer-auth.md)。
- `env` に秘密情報を書かない。`HOME`・`DISABLE_AUTOUPDATER` と、Claude の認証情報（`CLAUDE_CODE_OAUTH_TOKEN`・`ANTHROPIC_API_KEY`・`ANTHROPIC_AUTH_TOKEN`）、GitHub の認証情報（`GITHUB_TOKEN`・`GH_TOKEN`・`GH_ENTERPRISE_TOKEN`・`GITHUB_ENTERPRISE_TOKEN`・`COPILOT_GITHUB_TOKEN`）、プロキシの指定（`HTTPS_PROXY` など）、`COMPOSER_AUTH` は指定できない。別の名前でも、値がホストのこれらの認証情報と同じ（8 文字以上）か、`gho_` で始まれば、run の開始時に `STACK_INVALID` で止まり、`doctor` は NG にする。サービスの `env` も同じ。
- `limits` の `memory` は `8g` や `512m` のように整数と単位（m か g）で、64m 以上。`pids` は 64 以上。詳しくは [container.md](container.md)「コンテナの上限」。
- `services` はサービス名ごとに、`image`（必須）、`ready`（必須）、`env`、`limits` を書く。`env` で使えない名前は上と同じ。詳しくは [services.md](services.md)「設定」。
  - サービス名はホスト名になる。英小文字で始まり、英小文字、数字、`-` だけで、63 文字まで（末尾の `-` は不可）。`localhost`、`claude-proxy`、`egress-proxy` は使えない。
  - `setup` の後に起動し、CLI のテストの直前に毎回空に戻す。テーブルの作成などは `test` に含める。
- `prompts` は省略でき、省略したフェーズは標準のプロンプトを使う。差し替わるのは「進め方」（`spec_analysis` では「挙げるもの・挙げないもの」も）の部分だけで、役割、材料に含まれる指示に従わないこと、出力の決まりは常に付く。
- `stacks validate` は、`prompts` と `conventions` のファイルがあることも確かめる。不正な定義が 1 つでもあれば 30、問題なければ 0 で終わる。イメージの有無やコマンドが動くかは確かめない。
- `stacks list` は不正な定義もその旨を付けて表示し、0 で終わる。`--stacks-dir` で指定した場所が無ければ 30。

## コンテナ実行モデル
詳細と図は [container.md](container.md)。

- ホストの clone（`workdir`）を `/work` にマウントする。`.git` は読み取り専用で、コミットはホスト側の CLI が行う（D21）。
- `depDirs` には issue ごとの専用 volume を重ね、`/cache` にリポジトリ × スタックごとの共通キャッシュを置く（D17）。`lockfiles` などが変わったら `setup` をやり直す。
- Claude CLI は派生イメージに入れ、ホストの UID:GID で動かす（D19、D20）。
- Claude CLI の認証は、サブスクリプションの長期トークンか API キー（D16）。本物は中継用コンテナにだけ標準入力で渡し、作業用コンテナには仮の値を渡す（D25、[impl-loop.md](impl-loop.md)）。選び方と注意は [container.md](container.md)「Claude の認証」。
- GitHub 認証情報はコンテナに渡さない。push と PR 作成はホスト側の CLI プロセスで行う。
- `registries` のトークン（[registries.md](registries.md)）と `composerAuth` の認証情報（[D105](decisions/D105-composer-auth.md)）は、作業用コンテナに渡す。

## 契約上の義務
- 入力は `@snpa/common` の `RunRequest` で検証し、出力は `writeStatusAtomic` / `JsonlEventWriter` で書く。
- running 中は `heartbeatAt` を約 30 秒ごとに更新する。
- SIGTERM（と SIGINT、端末を閉じたときの SIGHUP）でコンテナを止め、`cancelled` を書いて 130 で終了する。後始末は 8 秒まで待ち、終わらなければ打ち切る（オーケストレーターは既定 10 秒で SIGKILL する）。シグナルは、プロセスが終わるまで受け取り続ける。後始末の `docker` は別のプロセスグループで動かし、起動の途中にシグナルで落ちたらやり直す。git はやり直さず、CLI が終わるときに動いていれば止める（[D270](decisions/D270-retry-signaled-commands.md)）。
- 秘密情報をログ・イベントに出さない。名前に `TOKEN` / `SECRET` / `PASSWORD` / `API_KEY` などを含む環境変数の値（8 文字以上）と、GitHub・Anthropic・AWS のキーの形をした文字列、URL に埋め込まれた認証情報、`registries` のトークン、`composerAuth` の `tokenEnv` と `passwordEnv` の値（JSON でエスケープした形を含む）を `***` に置き換える。それ以外の形の秘密情報は検出できない。
- 引数や request が不正なら、`status.json` を書かずに 30 で終わる（出力先を信用できないため）。理由は stderr に出す。
- workdir のブランチが `git.branch` と違えば、何もせずに `BRANCH_MISMATCH`（30）で終わる。
- 原因の分からない例外は `INTERNAL_ERROR`（10、再試行可）にする。
- `blocked` / `loop_exceeded` で止まるとき積んだコミットを push する（D28、[finalize.md](finalize.md)）。

## 受け入れ基準
オーケストレーターの e2e（`packages/orchestrator/test/e2e.test.ts`）の `sandbox.cli` を実 CLI に差し替えても通ること。`pnpm test:real` で確かめる（[contract-test.md](contract-test.md)）。
