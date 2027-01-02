# アーキテクチャ

## 目的
GitHub Issue に書かれた指示（仕様ドキュメント）をもとに、AI（Claude CLI）が隔離環境で TDD → 実装 → レビューを回し、Draft PR を作って人のレビューへ引き渡す。
AI が判断できない不明点は勝手に決めず、**回答案を提案し、人が承認してから進める**。

設計は OpenAI の Symphony を参考にしている（ポーリング型、issue ごとに隔離した workspace、人レビュー待ちの状態への引き渡し）。takt は使わない（[decisions.md](decisions.md)）。

## コンポーネント

```mermaid
flowchart LR
  subgraph GitHub
    I[Issues / ラベル / コメント]
    R[(リポジトリ<br/>ai/issue-N ブランチ)]
    PR[Draft PR]
  end
  subgraph Host["ホスト"]
    O[orchestrator<br/>packages/orchestrator]
    P[proposer<br/>AI の CLI のラッパー]
    S[sandbox CLI<br/>packages/sandbox]
    FS[(runs/&lt;runId&gt;/<br/>state.json / work / out)]
  end
  subgraph Container["Docker コンテナ"]
    C[Claude CLI headless]
  end

  I -- ポーリング --> O
  O -- ラベル・コメント --> I
  O -- clone / ブランチ作成 / 仕様コミット push --> R
  O -- request.json + spawn --> S
  S -- status.json / events.jsonl / 終了コード --> O
  O -- stdin JSON --> P
  P -- 回答案 JSON --> O
  S -- 実行 --> C
  C -- "ファイルの変更" --> FS
  S -- "コミット（ホスト側）" --> FS
  S -- push / PR 作成（ホスト側） --> R
  S --> PR
```

| コンポーネント | 場所 | 責務 | 状態 |
|---|---|---|---|
| common | `packages/common` | 契約スキーマ（zod）、JSON Schema、I/O ヘルパ、フィクスチャ | 実装済み |
| orchestrator | `packages/orchestrator` | Issue のポーリング、workspace/ブランチ準備、sandbox 起動・監視、結果に応じたラベル遷移、停止の記録と回答による再開 | 実装済み |
| sandbox CLI | `packages/sandbox` | 1 issue 分の開発フロー実行（コンテナ内 Claude）、push・PR 作成 | 実装済み（[cli-spec.md](cli-spec.md)） |
| proposer | `packages/orchestrator/src/proposer/`（外部コマンド） | ブロッカーへの回答案生成（`claude -p` か自作のコマンド） | 実装済み |

orchestrator は、1 つのリポジトリを扱う単位（`Orchestrator`）を、設定ごとに 1 つ作る。`snpa start --all` は、`~/.snpa/projects` のプロジェクトをまとめて 1 つのプロセスで動かし、同時に動く sandbox の合計を抑える（[orchestrator.md](orchestrator.md)「複数のプロジェクト」）。

## 境界（疎結合の原則）
オーケストレーターと sandbox は **CLI 境界のみ**で繋がる。互いのコードを import しない。共有するのは `@snpa/common` の契約だけ。

- 入力: `request.json`（オーケストレーターが書く）
- 出力: `status.json`（現在状態・原子的上書き）、`events.jsonl`（追記ログ）、終了コード
- 詳細は [contract.md](contract.md)

これにより sandbox は単体でも（人が手で）実行でき、オーケストレーターはテストで偽 CLI（`packages/orchestrator/scripts/fake-sandbox.ts`）に差し替えられる。

## 状態の持ち方
DB は持たない。現在の実装では、状態は次の 2 か所だけにある（Symphony 方式）。
- **トラッカーのラベル**（`ai:ready` / `ai:running` / `ai:blocked` …）: 人とのインターフェース。人はラベルで指示する。
- **`runs/<runId>/state.json`**: オーケストレーター内部の進行状態（再試行回数、提案の往復回数、承認済み解消内容など）。再起動時の復旧に使う。

人とのやり取りは `runs/<runId>/` の `stops/`・`receipts/`（agent → factory）と `replies/`（factory → agent）で行い、issue には種類と場所だけを知らせる（D4・D8）。詳細は [human-loop.md](human-loop.md)。

## ディレクトリ構成（実行時）

```
<runsRoot>/                    # config.runsRoot（.gitignore 済みの runs/ など）
  snpa-owner.json              # この runsRoot を使うリポジトリ
  .snpa-start-<乱数>.json      # 動いている snpa start（終われば消す）
  .trash/                      # 消す途中の run（ふだんは無い）
  issue-<N>/                   # runId = "issue-<N>"。issue が閉じて 14 日たつと消える
    state.json                 # オーケストレーターの run 状態（原子的書き込み）
    orchestrator-events.jsonl  # オーケストレーター側イベント（単一ライター）
    work/                      # リポジトリの clone（作業ブランチ ai/issue-<N> をチェックアウト）
    out/                       # sandbox の outputDir
      request.json             # 入力（起動ごとに上書き）
      status.json              # sandbox の現在状態
      status.prev.json         # 前回 attempt の status（次の起動の前に退避）
      events.jsonl             # sandbox イベント（attempt をまたいで追記、seq 継続）
      cli.log                  # sandbox の stdout/stderr
      sandbox.pid              # 実行中の sandbox の PID（オーケストレーターが書き、終われば消す）
```

`snpa start --all` では、`~/.snpa/projects/<プロジェクト>/` に `config.yaml` を置き、`runsRoot` を省略すれば、上の形が `<プロジェクト>/runs/` にできる。

## Git の流れ
1. オーケストレーターが issue 着手時に `work/` へ clone し、`ai/issue-<N>` を base から作って push する（既にリモートにあれば再利用）。
2. sandbox はその HEAD からコミットを積む（ブランチは切らない）。
3. ブロッカー解消時は、オーケストレーターが仕様ドキュメントへの追記を **同じブランチ** にコミット（`docs(spec): ...` + `Approved-by:` トレーラー）して push する。別 PR にはしない。
4. 最終的な push と Draft PR 作成は sandbox CLI がホスト側で行う（GitHub 認証情報をコンテナに入れない）。
5. 人が作業ブランチに push した変更は、再開前に `fetch` + `merge --ff-only` で取り込む（force は使わない）。

## リポジトリ構成

```
packages/
  common/
    src/schema.ts            契約（zod）とヘルパ
    src/io.ts                readStatus / writeStatusAtomic / JsonlEventWriter
    src/shim.ts              Volta などの shim 経由で起動されたかを見分ける（`snpa start` と `snpa doctor` で使う）
    src/issue-spec.ts        issue の本文を指示書にする整形と、`spec:` の行の読み取り（[issue-spec.md](issue-spec.md)）
    src/human-loop.ts、human-loop-io.ts  停止、回答、処理結果のスキーマと読み書き
    src/paths.ts             同じ場所を指すかを比べるためのパス
    src/alive.ts             heartbeat から、run が実行中かを見分ける（`snpa watch` と sandbox の表示で使う）
    src/terminal.ts          端末に出す文から制御文字を取り除く（sandbox の表示と `snpa reply` で使う）
    jsonschema/              生成された JSON Schema（他言語実装向け）
    fixtures/                契約のサンプル（テストで検証）
  orchestrator/
    src/start.ts             `snpa start`（設定の読み込み・ポーリングループ・シグナル処理）
    src/init.ts              `snpa init`（設定を作る）
    src/check.ts             `snpa start --check`（起動前の点検）
    src/default-config.ts    指定なしで読む設定の場所と、読んでよいかの確認。yaml.ts は設定の読み込み
    src/log-view.ts          `snpa start` のログの、端末での表示
    src/herdr.ts             herdr への状態の報告
    src/projects.ts          `snpa start --all` のプロジェクトの一覧、読み込み、検証
    src/reply.ts             `snpa reply`（停止の表示と回答の書き込み）。一覧の組み立ては reply-view.ts
    src/watch.ts             `snpa watch`（run の記録を見張り、停止や完了を 1 行ずつ出す。読むだけ）
    src/propose.ts           `snpa propose`（下の proposer/ を選ぶ）
    src/orchestrator/        本体（orchestrator / runner / git / state / replies / proposal / completion / config / auth / runs-root / slots / process-group / ports / events）
    src/adapters/            GitHubTracker（REST）、CommandProposer
    src/proposer/            回答案を作るコマンド（claude）と共通部分、消した Copilot 版の案内
    scripts/fake-sandbox.ts  契約だけ実装した偽 CLI（e2e 用）
    test/                    unit / e2e（実 git・実プロセス）
  sandbox/
    bin/snpa.mjs             入口
    src/
      cli / prepare / issue / doctor / clean     コマンドの入口（引数、人用の run の準備、issue の本文の取得、点検、片付け）
      status / status-list / follow              run の表示（1 件、一覧、流し続ける表示）
      run / flow / redact                        実行の枠（入出力と終了処理）、フローの型、秘密情報の除去
      container-flow / spec-analysis             フロー全体と仕様分析
      impl-loop / impl-prompts / findings        実装のループ、フェーズごとのプロンプト、レビューの指摘
      container / image / docker / limits        作業用コンテナ、派生イメージ、docker の呼び出し、上限
      services                                   テストに必要な DB など
      helper-container / proxy / egress          中継（認証情報）と外への出口。*-server.mjs がコンテナの中で動く
      registries / composer-auth                 レジストリと Composer の認証情報。registry-preload.cjs がコンテナの中で動く
      claude / auth                              Claude CLI の呼び出しと認証
      work-tree / workspace / pull-request       ホスト側の git、clone の検査、PR
      markdown                                   PR の本文に入れる AI の文の無害化
      stack                                      スタック定義
    test/                    unit / 実プロセス / 実際の Docker / stacks（同梱のスタックのサンプル）
  cli/                       人が使う `snpa` コマンド。sandbox と orchestrator を束ねる（D41）。npm に配るパッケージ
    bin/snpa.mjs             リポジトリの中で、ビルドせずに動かす入口
    src/                     main（コマンドの振り分け）、bin（配布物の入口）、skill（`snpa skill install` で /snpa-watch を書き出す）、completion（シェルの補完）、project-roots と status-all（`--all` の対象と一覧）
    scripts/build.ts         配布物（dist/）を作る。snpa.mjs と、実行時に読む *-server.mjs、stacks/（D14）、skills/snpa-watch/SKILL.md（`node packages/cli/bin/snpa.mjs` を `snpa` に置き換えて入れる）
    scripts/check-version.ts 配布物を変えたのに版を上げていない PR を、CI で止める（D47）
    scripts/with-package.ts  配布物をリポジトリの外に入れ、それを使ってコマンドを動かす（テスト用）
docs/                        本設計書
```
