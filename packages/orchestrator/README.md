# @agent-sandbox/orchestrator

Symphony 方式のポーリング型オーケストレーター。状態はトラッカーのラベルと `runs/<runId>/state.json` にのみ持つ（DB なし）。

## Issue の書き方
- 本文に `spec: <指示書のパス>` の行
- ラベル `stack:<名前>`（無ければ config.defaultStack）
- `blocked by #N`（N が open の間は着手しない）
- 着手は `ai:ready` ラベル

## ラベルの遷移
`ai:ready` → `ai:running` → `ai:review`（PR 完了）/ `ai:loop-exceeded`（人判断）/ `ai:failed`

`ai:running` → `ai:blocked`（提案コメント。人が回答案を編集し `ai:approved` を付ける）→ `ai:running`

自動処理できないものは `ai:needs-human`。対応後に `ai:ready` を付け直すと再開。

## 構成
- `src/orchestrator/` 本体（状態遷移、再試行、stall 検知、ブロッカー解消の提案→承認→再開）
- `src/adapters/` GitHub Issues（REST）、外部コマンド型の提案 AI
- `scripts/fake-sandbox.ts` 契約だけを実装した偽 CLI（e2e テスト用）
