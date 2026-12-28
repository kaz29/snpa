# 設計ドキュメント

snpa（GitHub Issues を起点に、Docker サンドボックス内の Claude に実装させ、人のレビューへ引き渡す仕組み）の設計書。
**実装コードを正**とし、コードと食い違ったらコードに合わせて直すこと。

| 文書 | 内容 | 状態 |
|---|---|---|
| [architecture.md](architecture.md) | 全体像・コンポーネント・境界・ディレクトリ構成 | 実装に追従 |
| [contract.md](contract.md) | オーケストレーター ⇔ sandbox の契約（request / status / events / 終了コード） | 実装済み（`packages/common`） |
| [orchestrator.md](orchestrator.md) | オーケストレーターの処理・状態遷移・ブロッカー解消フロー・設定 | 実装済み（`packages/orchestrator`） |
| [human-loop.md](human-loop.md) | 停止時の質問・回答をファイルでやり取りする仕様（`stops/` / `replies/` / `receipts/`） | 実装済み（試験用リポジトリで確認済み） |
| [stop-run.md](stop-run.md) | 実行中の run を、人が 1 件だけ止める方法 | 実装済み（#130） |
| [cli-spec.md](cli-spec.md) | sandbox CLI（snpa）の仕様 | 実装済み |
| [container.md](container.md) | コンテナ実行と、依存パッケージの置き場所（図と具体例） | 実装済み（フェーズの実行を除く） |
| [impl-loop.md](impl-loop.md) | 実装のループ（テスト → 実装 → レビュー）。認証情報の中継、権限、コミット、判定 | 実装済み（#17） |
| [egress.md](egress.md) | 外向きの通信の制限。許可する宛先の書き方と、残るリスク | 実装済み（#49） |
| [services.md](services.md) | テストに必要な付随サービス（DB など）の起動と初期化 | 実装済み（#97, #98） |
| [finalize.md](finalize.md) | push と Draft PR の作成、CI の定義の保護 | 実装済み（#18、#23） |
| [contract-test.md](contract-test.md) | 契約適合テスト。オーケストレーターの e2e を実 CLI で通す | 実装済み（#20） |
| [human-cli.md](human-cli.md) | 人用コマンド（`run --spec` / `status` / `doctor`） | 実装済み（#19） |
| [release.md](release.md) | npm への公開の手順。初回の公開と、Trusted Publishing の設定 | 0.1.0 を公開済み。workflow からの公開は未実施（#106） |
| [decisions.md](decisions.md) | 決定済みの方針とその理由 | — |
| [roadmap.md](roadmap.md) | 未決事項・既知の課題・残作業 | 作業の起点 |

読む順: architecture → contract → orchestrator → human-loop → cli-spec → container。作業を始めるときは roadmap から。

## 開発の前提
- Node.js ≥ 22 + TypeScript、pnpm monorepo。Python は使わない。
- 変更後は `pnpm typecheck && pnpm test` を通す。sandbox との境界や sandbox CLI を変えたら、`pnpm test:real` も通す（Docker が必要。CI では毎回動く）。同梱のスタックや、イメージと外への通信の扱いを変えたら、`pnpm test:stacks` も通す（外部のレジストリにもつなぐ）。`packages/cli` や、実行時に読むファイルを変えたら、`pnpm test:package` も通す（npm のレジストリにつなぐ）。
- 契約（`packages/common/src/schema.ts`）を変えたら `pnpm gen:jsonschema` で `packages/common/jsonschema/` を再生成し、[contract.md](contract.md) を更新する。
