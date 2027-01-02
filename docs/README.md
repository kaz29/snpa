# 設計ドキュメント

snpa（GitHub Issues を起点に、Docker サンドボックス内の Claude に実装させ、人のレビューへ引き渡す仕組み）の設計書。
**実装コードを正**とし、コードと食い違ったらコードに合わせて直すこと。

| 文書 | 内容 | 状態 |
|---|---|---|
| [architecture.md](architecture.md) | 全体像・コンポーネント・境界・ディレクトリ構成 | 実装に追従 |
| [contract.md](contract.md) | オーケストレーター ⇔ sandbox の契約（request / status / events / 終了コード） | 実装済み（`packages/common`） |
| [orchestrator.md](orchestrator.md) | オーケストレーターの処理・状態遷移・ブロッカー解消フロー・設定 | 実装済み（`packages/orchestrator`） |
| [human-loop.md](human-loop.md) | 停止時の質問・回答をファイルでやり取りする仕様（`stops/` / `replies/` / `receipts/`） | 実装済み（試験用リポジトリで確認済み） |
| [issue-spec.md](issue-spec.md) | issue の本文を指示書にする方法と、編集の確認 | 実装済み（#154） |
| [stop-run.md](stop-run.md) | 実行中の run を、人が 1 件だけ止める方法 | 実装済み（#130） |
| [cli-spec.md](cli-spec.md) | sandbox CLI（snpa）の仕様 | 実装済み |
| [container.md](container.md) | コンテナ実行と、依存パッケージの置き場所（図と具体例） | 実装済み（フェーズの実行を除く） |
| [impl-loop.md](impl-loop.md) | 実装のループ（テスト → 実装 → レビュー）。認証情報の中継、権限、コミット、判定 | 実装済み（#17） |
| [egress.md](egress.md) | 外向きの通信の制限。許可する宛先の書き方と、残るリスク | 実装済み（#49） |
| [registries.md](registries.md) | 認証が要る npm レジストリからの依存の取得。トークンの渡し方と、残るリスク | 実装済み（#104。実物のレジストリでは、Claude を使う run 全体だけ未確認） |
| [services.md](services.md) | テストに必要な付随サービス（DB など）の起動と初期化 | 実装済み（#97, #98） |
| [finalize.md](finalize.md) | push と Draft PR の作成、CI の定義の保護 | 実装済み（#18、#23） |
| [contract-test.md](contract-test.md) | 契約適合テスト。オーケストレーターの e2e を実 CLI で通す | 実装済み（#20） |
| [human-cli.md](human-cli.md) | 人用コマンド（`run --spec` / `run --issue` / `status` / `doctor`） | 実装済み（#19、#154） |
| [cloud.md](cloud.md) | クラウド（Azure）で動かす方針と、複数のリポジトリの扱い | 案（未実装、実機では未確認） |
| [copilot-cli.md](copilot-cli.md) | 実装のループを Copilot CLI でも動かす設計 | 案（未承認、未実装、実機では未確認） |
| [i18n.md](i18n.md) | 表示の言語の決め方、文の書き方、用語の対訳表 | 土台は実装済み（#172）。表示の英訳は未実装 |
| [release.md](release.md) | npm への公開の手順。初回の公開と、Trusted Publishing の設定 | 手順 |
| [decisions/](decisions/)、[decisions.md](decisions.md) | 決定済みの方針とその理由。新しいものは `decisions/` に 1 件 1 ファイルで書き、D1〜D55 は `decisions.md` の表にある | — |

読む順: architecture → contract → orchestrator → human-loop → cli-spec → container。残作業は [issue の一覧](https://github.com/kaz29/snpa/issues) にある。

## 開発の前提
開発の決まりと、変更したら流すテストは [AGENTS.md](../AGENTS.md) にまとめた。
