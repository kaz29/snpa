# agent-orchestrator

agent.sandbox（CLI）を束ねる管理層。Symphony 方式のポーリング型オーケストレーター。

- `src/schema.ts` … sandbox との契約（request.json / status.json / events.jsonl / 終了コード）
- `src/orchestrator/` … 本体（状態遷移、再試行、stall検知、ブロッカー解消の提案→承認→再開）
- `src/adapters/` … GitHub Issues（REST）、外部コマンド型の提案AI
- `scripts/fake-sandbox.ts` … 契約だけを実装した偽CLI（テスト用）

## Issue の書き方
- 本文に `spec: <指示書のパス>` の行
- ラベル `stack:<名前>`（無ければ config.defaultStack）
- `blocked by #N`（Nが open の間は着手しない）
- 着手は `ai:ready` ラベル

## ラベルの遷移
`ai:ready` → `ai:running` → `ai:review`（PR完了）/ `ai:loop-exceeded`（人判断）/ `ai:failed`
`ai:running` → `ai:blocked`（提案コメント。人が回答案を編集し `ai:approved` を付ける）→ `ai:running`
自動処理できないものは `ai:needs-human`。対応後に `ai:ready` を付け直すと再開。

## 動かす
```
npm install
npm test                      # 契約 + 単体 + e2e（実git・実プロセス・偽sandbox）
GITHUB_TOKEN=... npx tsx src/main.ts config.example.json
```

## 未実装・要確認
- GitHub アダプタは実APIで未検証（モックfetchの単体テストのみ）
- `proposer` の実体（claude -p を呼ぶラッパー）は未作成。入出力は src/adapters/command-proposer.ts を参照
- 早期Draft PR、事前のAI点検（現状は規則ベース）、複数リポジトリ対応
- 提案コメントIDは state.json にのみ保持（ファイル消失時の復旧は未対応）
