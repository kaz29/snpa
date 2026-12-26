# sandbox CLI（asbx）仕様 — ドラフト

> **状態: ドラフト（`run --request` の基盤、コンテナの用意と片付け、`spec_analysis`、`stacks`、`doctor` だけ実装済み）**。契約部分（[contract.md](contract.md)）は確定・実装済み。それ以外は方針レベルで、未決事項は「未決」と明記している（一覧は [roadmap.md](roadmap.md)）。

## 位置づけ
1 issue 分の開発フローを、Docker コンテナ内の Claude CLI（headless）で実行する CLI。オーケストレーターからも人の手でも起動できる。
実装場所は `packages/sandbox`。新規に作る（[decisions.md](decisions.md) の D15）。

## 実装状況
`run --request` の入出力・heartbeat・中断・終了処理と、コンテナの用意（依存のインストールまで）、`spec_analysis` は実装済み。不明点があれば `blocked`（40）で終わる。無ければ、`test_impl` 以降が未実装なので `NOT_IMPLEMENTED`（30）で終わる。

- `bin/asbx.mjs`: 入口。どのディレクトリからでも起動できる
- `src/cli.ts`: 引数と request の検証、シグナルの受け取り
- `src/run.ts`（`executeRun`）: 実行の枠。status / events / heartbeat / 終了コードを一手に書く
- `src/flow.ts`: フローの型。フェーズの実装は `FlowContext`（`phase` / `update` / `emit` / `signal`）だけを通して報告し、結果を返すか `RunFailure` を投げる
- `src/redact.ts`: 秘密情報の除去
- `src/stack.ts`: スタック定義のスキーマと読み込み（`stacks list` / `stacks validate`）
- `src/doctor.ts`: 前提の点検
- `src/container-flow.ts`: コンテナを用意してフローを実行し、最後に消す
- `src/spec-analysis.ts`: 仕様分析のプロンプト、結果の形、指示書の読み込み。`src/claude.ts`: コンテナ内の Claude の起動と、失敗の分類
- `src/container.ts`: コンテナと volume の操作、`setup`。`src/image.ts`: 派生イメージ。`src/clean.ts`: 片付け。`src/workspace.ts`: clone の検査と `depDirs` の展開。`src/docker.ts`: `docker` コマンドの実行

オーケストレーターの `sandbox.cli` には `node` の実体と `bin/asbx.mjs` を絶対パスで指定する（例: `packages/orchestrator/config.example.json`）。Volta の shim の `node` を挟むと SIGTERM が届かず、CLI が残る。書くべきパスは `asbx doctor` で分かる。

## コマンド

| コマンド | 用途 |
|---|---|
| `run --request <request.json>` | オーケストレーター用。`RunRequest` を検証して実行 |
| `run --spec <path> --stack <name> [--max-loops N]` | 人用。内部で request を組み立てる（runId・outputDir・ブランチの決め方は要設計） |
| `status <outputDir>` | `status.json` を人向けに表示 |
| `stacks list` / `stacks validate [name]` | スタック定義の一覧・検証（実装済み）。`--stacks-dir <dir>` で場所を変えられる（`run` も同じ） |
| `clean --output-dir <dir>` | run のコンテナと専用 volume を消す（実装済み）。共通キャッシュは残す。成功と「何も無い」は 0、実行中や Docker の失敗は 10、引数の誤りは 30。[container.md](container.md)「片付け」 |
| `doctor [--stack <name>]` | 前提の点検（実装済み）。Node.js（Volta などの shim を経由していないか）、ユーザー、git、Docker、Claude の認証、ディスク、スタック定義。何も変更しない。NG が 1 つでもあれば 30。API キーはモデルの一覧の取得で確かめる（料金はかからない）。トークンは有無だけを見る |

## フロー（固定）

```mermaid
flowchart LR
  A[spec_analysis] -->|不明点あり| B([blocked 40])
  A --> T[test_impl] --> P[prod_impl] --> R[review]
  R -->|approve| F[finalize: push + Draft PR] --> OK([succeeded 0])
  R -->|changes_requested かつ loop < max| T
  R -->|changes_requested かつ loop = max| L([loop_exceeded 20])
```

- **spec_analysis**: 指示書とコードを読み、不明点があれば `blockers[]`（id, kind, question, evidence, impact, options）を出して `blocked`（40）で終了。`resume` では `resolutions` をプロンプトに注入し、承認済み仕様コミットから続ける。
- **test_impl → prod_impl**: TDD。テスト実行結果は `tests_ran` イベント。
- **review**: 実装とは**別セッション**の Claude で行う。`review_result` イベントと `status.lastReview` を出す。
- **ループ**: `request.loopStart` から数える（1 以上なら、そのループをやり直す）。`changes_requested` かつ `loop < maxLoops` なら再実装。上限で `loop_exceeded`（20）、`lastReview` に未解消の指摘数と要約を入れる。
- **finalize**: ホスト側プロセスで push → Draft PR 作成 → `pushed` / `pr_created`。

### spec_analysis の詳細

```mermaid
flowchart LR
  S["指示書を読む<br/>（ホスト側）"] -->|workdir の外・空・無い| X([SPEC_INVALID 30])
  S --> C["コンテナ内の Claude<br/>（読むだけ）"] --> V{結果の検証}
  V -->|不明点あり| B([blocked 40])
  V -->|不明点なし| N([次のフェーズ])
  V -->|形が不正・id が重複| I([CLAUDE_OUTPUT_INVALID 10])
```

- Claude に渡すのは、issue の番号と題名、指示書の本文、スタックの `conventions`。リポジトリの `CLAUDE.md` は自動では読み込まれず、材料として読めるだけ
- モデルは指定せず、Claude CLI の既定に任せる。使ったモデル、ターン数、API 料金に換算した額を `log` イベントに残す
- `resolutions` と `instructions` はまだ渡していない（#16）。承認された回答は仕様にコミットされるので、指示書としては読まれる

| エラー | 再試行 | 意味 |
|---|---|---|
| `AUTH_MISSING` | しない | 認証情報の環境変数が無い |
| `SPEC_INVALID` | しない | 指示書が無い、空、または workdir の外を指している（リンクを含む） |
| `CLAUDE_USAGE_LIMIT` | しない | サブスクリプションの利用枠切れ。数分後の自動再試行では直らないことが多いので、人に渡す |
| `CLAUDE_AUTH_FAILED` | しない | トークンか API キーが無効（401 / 403） |
| `CLAUDE_REQUEST_REJECTED` | しない | 残高や上限額の不足、使えないモデルなど（408 と 429 を除く、その他の 4xx） |
| `CLAUDE_TIMEOUT` | する | 20 分以内に終わらない |
| `CLAUDE_OUTPUT_INVALID` | する | 結果が決まった形になっていない |
| `CLAUDE_FAILED` | する | 混雑、一時的な制限、異常終了など |

分類には、Claude CLI の JSON 出力の `api_error` と `api_error_status` を使う。文言では判定しない。

## 契約との対応

| フロー上の出来事 | status | events | 終了コード |
|---|---|---|---|
| 起動 | `state=running, phase=spec_analysis` | `run_started` | — |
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

## スタック定義 `stacks/<name>/stack.yaml`

```yaml
image: ghcr.io/example/node22:latest
setup: ["pnpm install --frozen-lockfile"]
test: "pnpm test"
lint: "pnpm lint"
depDirs: ["node_modules", "packages/*/node_modules"]  # 専用 volume を重ねるディレクトリ
lockfiles: ["pnpm-lock.yaml"]        # 変わったら setup をやり直す
env: { npm_config_store_dir: /cache/pnpm }  # コンテナ全体に渡す環境変数
prompts:
  spec_analysis: prompts/spec_analysis.md
  test_impl: prompts/test_impl.md
  prod_impl: prompts/prod_impl.md
  review: prompts/review.md
conventions: conventions.md
reviewPoints: ["セキュリティ", "テストの網羅性", ...]
```
置き場所はこのリポジトリの `stacks/`（D18）。スキーマは `packages/sandbox/src/stack.ts`、サンプルは `stacks/node-pnpm`。

- 必須は `image` と `test`。知らない項目はエラーにする。
- スタック名は英数字で始まり、`[A-Za-z0-9._-]` だけを使える。
- `depDirs` は clone からの相対パス、`prompts` と `conventions` はスタックのディレクトリからの相対パス。`.` と `..` は使えない。
- `depDirs` の `*` は途中の階層だけに使える（`**` は不可）。
- `lockfiles` を省略すると、毎回 `setup` を実行する。
- `env` に秘密情報を書かない。`HOME`・`DISABLE_AUTOUPDATER` と、Claude の認証情報（`CLAUDE_CODE_OAUTH_TOKEN`・`ANTHROPIC_API_KEY`・`ANTHROPIC_AUTH_TOKEN`）は指定できない。
- `prompts` は省略でき、省略したフェーズは標準のプロンプトを使う（`spec_analysis` 以外は #17 で用意する）。`spec_analysis` で差し替わるのは「進め方・挙げるもの・挙げないもの」の部分だけで、役割、材料に含まれる指示に従わないこと、出力の決まりは常に付く。
- `stacks validate` は、`prompts` と `conventions` のファイルがあることも確かめる。不正な定義が 1 つでもあるか、定義が 1 つも無ければ 30、問題なければ 0 で終わる。イメージの有無やコマンドが動くかは確かめない。
- `stacks list` は不正な定義もその旨を付けて表示し、0 で終わる。

## コンテナ実行モデル
詳細と図は [container.md](container.md)。

- ホストの clone（`workdir`）を `/work` にマウントする。`.git` は読み取り専用で、コミットはホスト側の CLI が行う（D21）。
- `depDirs` には issue ごとの専用 volume を重ね、`/cache` にリポジトリ × スタックごとの共通キャッシュを置く（D17）。`lockfiles` などが変わったら `setup` をやり直す。
- Claude CLI は派生イメージに入れ、ホストの UID:GID で動かす（D19、D20）。
- Claude CLI の認証は、サブスクリプションの長期トークンか API キー（D16）。`docker` の引数に値を書くと、ホストのプロセス一覧から見えるので、`-e <変数名>`（名前だけ）で、Claude を動かすときだけ渡す。選び方と注意は [container.md](container.md)「Claude の認証」。
- GitHub 認証情報はコンテナに渡さない。push と PR 作成はホスト側の CLI プロセスで行う。

## 契約上の義務
- 入力は `@agent-sandbox/common` の `RunRequest` で検証し、出力は `writeStatusAtomic` / `JsonlEventWriter` で書く。
- running 中は `heartbeatAt` を約 30 秒ごとに更新する。
- SIGTERM（と SIGINT）でコンテナを止め、`cancelled` を書いて 130 で終了する。後始末は 8 秒まで待ち、終わらなければ打ち切る（オーケストレーターは既定 10 秒で SIGKILL する）。
- 秘密情報をログ・イベントに出さない。名前に `TOKEN` / `SECRET` / `PASSWORD` / `API_KEY` などを含む環境変数の値（8 文字以上）と、GitHub・Anthropic・AWS のキーの形をした文字列、URL に埋め込まれた認証情報を `***` に置き換える。それ以外の形の秘密情報は検出できない。
- 引数や request が不正なら、`status.json` を書かずに 30 で終わる（出力先を信用できないため）。理由は stderr に出す。
- workdir のブランチが `git.branch` と違えば、何もせずに `BRANCH_MISMATCH`（30）で終わる。
- 原因の分からない例外は `INTERNAL_ERROR`（10、再試行可）にする。
- `blocked` / `loop_exceeded` で止まるとき積んだコミットを push するかは**未決**（案: 常に push してから終了）。

## 受け入れ基準
オーケストレーターの e2e（`packages/orchestrator/test/e2e.test.ts`）の `sandbox.cli` を実 CLI に差し替えても通ること（契約適合テスト）。
