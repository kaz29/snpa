# @agent-sandbox/orchestrator

Symphony 方式のポーリング型オーケストレーター。状態はトラッカーのラベルと `runs/<runId>/` のファイルにのみ持つ（DB なし）。

## Issue の書き方
- 本文に `spec: <指示書のパス>` の行
- ラベル `stack:<名前>`（無ければ config.defaultStack）
- `blocked by #N`（N が open の間は着手しない）
- 着手は `ai:ready` ラベル

## ラベルの遷移
`ai:ready` → `ai:running` → `ai:review`（PR 完了）

止まると `ai:blocked`（質問あり）/ `ai:loop-exceeded` / `ai:failed` / `ai:needs-human` になり、内容を `runs/<runId>/stops/` に書く。人が `replies/` に回答を書くと、再開（`ai:running`）または中止（ラベルなし）する。`ai:blocked` 以外は `ai:ready` の付け直しでも仕切り直せる。

## 停止への回答
`factory` コマンドができるまでは、付属のスクリプトで回答する。`runsRoot` は設定と同じ場所を指定する（相対パスは `packages/orchestrator` から）。

```bash
pnpm --filter @agent-sandbox/orchestrator reply ./runs                               # 未解決の停止と回答案を表示
pnpm --filter @agent-sandbox/orchestrator reply ./runs issue-12 resume --use-draft   # 回答案のまま再開
pnpm --filter @agent-sandbox/orchestrator reply ./runs issue-12 resume --answer b1="最大50" --instructions "変更は小さく"
pnpm --filter @agent-sandbox/orchestrator reply ./runs issue-12 abort                # 中止
```

`runs/` に書ける人は誰でも承認できる。アクセス制限はマシンとディレクトリの権限で行う。形式と動作は [docs/human-loop.md](../../docs/human-loop.md)。

## 構成
- `src/orchestrator/` 本体（状態遷移、再試行、stall 検知、停止の記録と回答による再開）
- `src/adapters/` GitHub Issues（REST）、外部コマンド型の提案 AI
- `src/proposer/` 回答案を作るコマンド（`claude.ts` / `copilot.ts`）
- `scripts/reply.ts` 停止の表示と回答の書き込み
- `scripts/fake-sandbox.ts` 契約だけを実装した偽 CLI（e2e テスト用）
