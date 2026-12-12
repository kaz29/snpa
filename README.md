# agent-sandbox

agent.sandbox（Docker サンドボックスで開発させる CLI）と、複数 sandbox を管理するオーケストレーターの monorepo。

```
packages/
  common/        @agent-sandbox/common        契約スキーマ（zod）と I/O ヘルパ。sandbox と orchestrator で共有
  orchestrator/  @agent-sandbox/orchestrator  ポーリング型オーケストレーター（GitHub Issues → sandbox 起動 → 人の判断）
  (sandbox/)     agent.sandbox CLI 本体。common の契約に合わせて今後ここに置く
```

## 方針
- **疎結合**: オーケストレーターと sandbox は CLI 境界のみで繋がる。契約は `request.json`（入力）、`status.json`（現在状態）、`events.jsonl`（追記ログ）、終了コード。
- **common に置くもの**: 契約スキーマ、`readStatus` / `writeStatusAtomic` / `JsonlEventWriter`、JSON Schema 生成、フィクスチャ。sandbox 側もこれを import すれば契約違反を型と実行時検証で検出できる。
- 設計は OpenAI の Symphony を参考にしている（takt は使わない）。

## 開発
```bash
pnpm install
pnpm typecheck
pnpm test                 # common（契約・I/O）+ orchestrator（単体・e2e: 実git・実プロセス・偽sandbox）
pnpm gen:jsonschema       # packages/common/jsonschema を再生成
GITHUB_TOKEN=... pnpm --filter @agent-sandbox/orchestrator start packages/orchestrator/config.example.json
```

各パッケージの詳細は `packages/*/README.md`（orchestrator）を参照。

## 未実装・要確認
- GitHub アダプタは実 API で未検証（モック fetch の単体テストのみ）
- `proposer`（ブロッカー解消案を作る AI）の実体は未作成
- 早期 Draft PR、事前の AI 点検（現状は規則ベース）、複数リポジトリ対応
- パッケージは TS ソースを直接参照（`exports` が `src/index.ts`）。配布が必要になったらビルドを追加する
