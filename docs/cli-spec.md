# sandbox CLI（agent.sandbox）仕様 — ドラフト

> **状態: ドラフト（未実装）**。契約部分（[contract.md](contract.md)）は確定・実装済み。それ以外は方針レベルで、未決事項は「未決」と明記している（一覧は [roadmap.md](roadmap.md)）。

## 位置づけ
1 issue 分の開発フローを、Docker コンテナ内の Claude CLI（headless）で実行する CLI。オーケストレーターからも人の手でも起動できる。
実装場所は `packages/sandbox`（予定。既存の社内 agent.sandbox CLI を取り込むか、別リポジトリのまま契約対応するかは**未決**）。

## コマンド

| コマンド | 用途 |
|---|---|
| `run --request <request.json>` | オーケストレーター用。`RunRequest` を検証して実行 |
| `run --spec <path> --stack <name> [--max-loops N]` | 人用。内部で request を組み立てる（runId・outputDir・ブランチの決め方は要設計） |
| `status <outputDir>` | `status.json` を人向けに表示 |
| `stacks list` / `stacks validate [name]` | スタック定義の一覧・検証 |
| `doctor` | 前提（Docker、Claude 認証、git、ディスク等）の点検 |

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

## スタック定義 `stacks/<name>/stack.yaml`（案）

```yaml
image: ghcr.io/example/node22:latest
setup: ["pnpm install --frozen-lockfile"]
test: "pnpm test"
lint: "pnpm lint"
depDirs: ["node_modules", "packages/*/node_modules"]  # named volume を重ねるディレクトリ（glob 可）
prompts:
  spec_analysis: prompts/spec_analysis.md
  test_impl: prompts/test_impl.md
  prod_impl: prompts/prod_impl.md
  review: prompts/review.md
conventions: conventions.md
reviewPoints: ["セキュリティ", "テストの網羅性", ...]
```
スキーマは `stacks validate` で検証する（zod で定義し、common か sandbox パッケージに置く）。

## コンテナ実行モデル
- ホストの clone（`workdir`）をコンテナにマウントする。
- `depDirs` には named volume を重ねて I/O 性能を確保。ロックファイルのハッシュが変わったら再インストール。
- volume の単位は**未決**（案: run=issue ごとの専用 volume + 全 run 共通のパッケージキャッシュ volume）。issue クローズ時に専用 volume を削除。
- UID/権限: ホストのファイル所有者と合わせる（要設計）。
- Claude CLI の認証方式（API キー / Bedrock / `~/.claude` の資格情報）とコンテナへの渡し方は**未決**。
- GitHub 認証情報はコンテナに渡さない。push と PR 作成はホスト側の CLI プロセスで行う。

## 契約上の義務
- 入力は `@agent-sandbox/common` の `RunRequest` で検証し、出力は `writeStatusAtomic` / `JsonlEventWriter` で書く。
- running 中は `heartbeatAt` を約 30 秒ごとに更新する。
- SIGTERM でコンテナを止め、`cancelled` を書いて 130 で終了する。
- 秘密情報をログ・イベントに出さない。
- `blocked` / `loop_exceeded` で止まるとき積んだコミットを push するかは**未決**（案: 常に push してから終了）。

## 受け入れ基準
オーケストレーターの e2e（`packages/orchestrator/test/e2e.test.ts`）の `sandbox.command` を実 CLI に差し替えても通ること（契約適合テスト）。
