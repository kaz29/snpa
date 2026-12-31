# ロードマップ（未決事項・既知の課題・残作業）

最終更新: 2026-12-29。旧 `TODO.md` をここに統合した。完了したらチェックを付け、関連する設計書も更新すること。
残作業は GitHub Issues に起票済み（各項目末尾の `#N`）。M4 は必要になったら起票する。

## 未決事項（先に決める）
- クラウドで動かす基盤（ACA Sandboxes か VM か）。実機での確認の結果で決める。[cloud.md](cloud.md)「未決事項」

## 既知の課題（コード調査で判明）
✅ は対応済み（内容は当時の記録）。

| ID | 内容 | 場所 | 対応案 |
|---|---|---|---|
| K1 (#4) ✅ | `baseBranch` が `"main"` 固定 | `orchestrator.ts`（dispatchReady / startRun） | `config.repo.baseBranch` を追加 |
| K2 (#3) ✅ | `ai:ready` 付け直し（ループをリセット）と blocked 解消後（引き継ぐ）がどちらも `mode: "resume"` で、sandbox が区別できない。自動再試行時のループ扱いも未定義 | `schema.ts` RunRequest | `RunRequest` に `loopStart` と `instructions` を追加（[contract.md](contract.md)、D9） |
| K3 (#5) ✅ | `escalate`（needs-human）しても `state.json` の `status` が `running` のまま残るケースがある（cancelled、提案作成の失敗など）。再起動時に `recover()` が再開してしまう | `orchestrator.ts` handleExit / proposeBlockers | escalate 時に state を `done` にする。e2e を追加 |
| K4 (#6) ✅ | 再試行可否の判定が common の `isRetryable`（不明なら不可）とオーケストレーター（不明なら可）で異なる | `orchestrator.ts` handleExit / `schema.ts` | どちらかに統一し、オーケストレーターは `isRetryable` を使う |
| K5 (#25) | 提案コメント ID を `state.json` からしか復旧できない（`PROPOSAL_MARKER` は出力しているが未使用） | `proposal.ts` | [human-loop.md](human-loop.md) の実装でコメントを使わなくなるため、対応しない |
| K6 (#7) ✅ | フィクスチャの runId（`gh-123-...`）とオーケストレーターの runId（`issue-123`）の形式が違う | `packages/common/fixtures` | 形式を決めてフィクスチャを揃える |
| K7 (#24) ✅ | `preflight_blocked` イベントが未使用 | `schema.ts` | AI による事前点検は作らないと決め（D35）、イベントを削除 |
| K8 ✅ | `GitHubTracker.listByLabel` / `getLabelActor` がページングしない（100 件まで）。**セキュリティ上の問題あり**: イベントは古い順に返るため、101 件以上の issue では `getLabelActor` が最新ではなく古い `ai:approved` の付与者を返す。承認者でない人が付けた approved が、過去の承認者の名前で通り、`Approved-by:` も偽られる | `adapters/github.ts` | Link ヘッダーを辿って最終ページまで取得し、最新の付与者を使う。101 件以上のケースのテストを追加 |
| K9 ✅ | **セキュリティ**: issue 本文の `spec:` パスを検証せずに workDir と結合している。`../` で workDir の外を指せるため、ホスト上のファイルが提案 AI のプロンプトと公開の提案コメントに載り、承認時には `appendFileSync` でそのファイルに追記される | `orchestrator.ts`（spec 読み込み / 承認時の追記） | パスを解決して workDir 配下でなければ needs-human にする。[orchestrator.md](orchestrator.md) に制約を明記し、e2e を追加 |
| K10 (#33) ✅ | run 終了時（succeeded / loop_exceeded / failed）のラベル・コメント更新に失敗すると、伝え直されず `ai:running` のまま残る | `orchestrator.ts` handleExit | needs-human の `pendingEscalation` と同様に、未送信の結果を state に残して伝え直す。停止理由の記録は `stops/` が担う（[human-loop.md](human-loop.md)）。ラベルの再送は `pendingLabel` で対応済み。完了コメント（PR リンク）は `pendingComment` で再送する |
| K11 (#34) ✅ | JSON として壊れた `state.json` が 1 つあると `recover()` が例外になり起動できない。スキーマ不一致は黙って「state なし」扱いになる | `state.ts` loadState / listStates | 対象の run だけを止めて人に引き渡し、他の run は復旧する |

## マイルストーン

### M1: 契約の詰め・オーケストレーターの修正（sandbox 実装の前提）
- [x] K2: ループの扱いを契約に追加（`schema.ts`、JSON Schema、フィクスチャ、`fake-sandbox`、[contract.md](contract.md)） (#3)
- [x] K1: baseBranch の設定化 (#4)
- [x] K3: escalate 時の state 更新 + e2e (#5)
- [x] K4: 再試行判定の統一 (#6)
- [x] K8 / K9: 承認者チェックの回避と spec パス外参照の修正（セキュリティ）
- [x] K6: runId 形式の統一 (#7)
- [x] GitHub Actions（`pnpm install --frozen-lockfile && pnpm typecheck && pnpm test`） (#8)
- [x] 再試行の起動に失敗すると run が `ai:running` のまま止まる問題の修正（`startDueRetries`） (#9)
- [x] K10: run 終了時の通知失敗の伝え直し (#33)
- [x] オーケストレーターの終了時に sandbox の終了を待つ（再起動時の二重実行を防ぐ）。強制終了で残った sandbox も、次の起動で止めてから再開する (#45)
- [x] K11: 壊れた `state.json` があっても起動できるようにする (#34)

### M2: sandbox CLI（`packages/sandbox`）— 未決は無し（Q1 は D16、Q2 は D15、Q3 は D17、Q4 は D28 で決定）
仕様: [cli-spec.md](cli-spec.md)
- [x] `run --request` の基盤: `RunRequest` で入力を検証し、`writeStatusAtomic` / `JsonlEventWriter` で出力。heartbeat、SIGTERM→130、秘密情報の除去。フローは未実装で、`NOT_IMPLEMENTED`（30）で終わる。コンテナの停止は #14 で中断の合図につなぐ (#12)
- [x] スタック定義 `stacks/<name>/stack.yaml` のスキーマと `stacks list|validate` (#13)
- [x] spec_analysis: 不明点を検出したら `blocked`（40）と `blockers[]` (#15)。詳細は [cli-spec.md](cli-spec.md)「spec_analysis の詳細」
- [x] `resume`: `resolutions` を spec_analysis に注入し、承認済み仕様コミットから継続 (#16)。詳細は [cli-spec.md](cli-spec.md)「再開（resume）」
- [x] test_impl → prod_impl → review（別セッション）のループ、`review_result` / `lastReview`、上限で `loop_exceeded`（20） (#17)。詳細は [impl-loop.md](impl-loop.md)。仕様分析は不明点を見落とすことがあるので、実装中に気づいた不明点も `blocked` になる（[cli-spec.md](cli-spec.md)「再開（resume）」）
- [x] コンテナ実行: clone マウント、depDirs への volume 重ね掛け（ロックファイルハッシュで再インストール判定）、キャッシュ volume（D17）、UID/権限、issue クローズ時の volume 削除 (#14)。詳細は [container.md](container.md)
- [x] コンテナから外向きの通信を制限する (#49)。詳細は [egress.md](egress.md)
- [x] finalize（ホスト側）: push → Draft PR → `pushed` / `pr_created` (#18)。詳細は [finalize.md](finalize.md)
- [x] `run --spec ... --stack ...`、`status`、`doctor`（人用） (#19)。詳細は [human-cli.md](human-cli.md)
- [x] 契約適合テスト: e2e の `sandbox.cli` を実 CLI に差し替えても通る (#20)。詳細は [contract-test.md](contract-test.md)

### M3: オーケストレーターの実運用化
- [x] 人とのやり取りを `stops/` / `replies/` / `receipts/` に移す。スキーマ、停止の記録、回答の取り込み、状態ラベルの再送（`pendingLabel`）、再起動時の復旧、旧 `state.json` が残っていれば起動時にエラーにする確認、コメント承認の廃止、e2e（停止の記録と回答の適用それぞれの途中で落ちた場合を含む）（[human-loop.md](human-loop.md)） (#37)
- [x] `proposer` の実体（`claude -p` を呼ぶ `snpa propose claude`。`src/proposer/claude-cli.ts`。入出力は `src/adapters/command-proposer.ts`）。結果は `stops/<stopId>.draft.json` に保存する。`blocked` 以外の停止への回答案の形式は未決 (#21)
- [x] `proposer` の Copilot CLI 版（`snpa propose copilot`。`src/proposer/copilot-cli.ts`）。CLI によらない部分は `src/proposer/common.ts` に分けた。Codex CLI は対象外（D33） (#76)
- [x] GitHub アダプタを実 API（github.com）で検証。必要なトークン権限は [orchestrator.md](orchestrator.md)「GitHub のトークン」 (#22)
- [x] 早期 Draft PR。ブランチの作成時は差分が無いので、実装がテストを通ったときに開く。詳細は [finalize.md](finalize.md) (#23)
- [x] 事前点検の AI 化は、`spec_analysis` と役割が重なるので作らない（D35）。未使用の `preflight_blocked` は削除。K7 (#24)
- [x] K5: 対応不要。`stops/` / `replies/` に移行し、提案コメントを使わなくなった (#25)
- [x] `approvers` の廃止。承認できるのは `runs/` に書ける人（[human-loop.md](human-loop.md)）。設定に残っていれば起動時にエラーにする (#26)
- [x] 起動前の点検（トークン、ラベル、`cloneUrl` など）。`snpa start --check`。sandbox 側の前提は `snpa doctor`（#19）を呼ぶ。詳細は [orchestrator.md](orchestrator.md)「起動前の点検」 (#52)
- [x] `runs/` の保持期間と掃除。issue が閉じて 14 日たった run を丸ごと消す（D36）。詳細は [orchestrator.md](orchestrator.md)「`runs/` の保持期間」 (#27)
- [x] 実行中の run を、人が 1 件だけ止められるようにする。詳細は [stop-run.md](stop-run.md) (#130)

### M4: 共通・運用（必要になったら）
- [ ] 各パッケージの README を整備（設計の詳細は docs/ へリンク）
- [x] npm に配るもの（`snpa`）のビルド。開発では今までどおり TS ソース直参照 + tsx（D14） (#106)
- [x] タグから npm に公開する workflow と手順（[release.md](release.md)、D42） (#106)
- [x] テストに必要な付随サービス（DB など）。詳細は [services.md](services.md)（D38） (#97, #98)
- [ ] GHES での動作確認（`repo.apiBase`）。使う環境が出てきたら (#89)
- [ ] sandbox の中の AI に Copilot CLI も選べるようにする。設計案は [copilot-cli.md](copilot-cli.md)。実装の前に、人が本物の PAT と CLI で確かめる (#77)
- [ ] クラウドで動かす。設計案は [cloud.md](cloud.md)
- [ ] 複数リポジトリ対応。設計案は [cloud.md](cloud.md)「複数のリポジトリ」（段階 1 の `snpa start --all` は実装済み）
