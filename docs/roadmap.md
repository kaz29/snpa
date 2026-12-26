# ロードマップ（未決事項・既知の課題・残作業）

最終更新: 2026-12-26。旧 `TODO.md` をここに統合した。完了したらチェックを付け、関連する設計書も更新すること。
残作業は GitHub Issues に起票済み（各項目末尾の `#N`）。M4 は必要になったら起票する。

## 未決事項（先に決める）
| ID | 論点 | 影響先 | 案 |
|---|---|---|---|
| Q1 (#10) | Claude CLI の認証方式（API キー / Bedrock / `~/.claude` の資格情報）とコンテナへの渡し方 | sandbox, `doctor` | — |
| Q2 (#11) | 既存の社内 agent.sandbox CLI の実装言語と現状の入力形式 → `packages/sandbox` に取り込むか、別リポジトリのまま契約対応するか | M2 全体 | — |
| Q3 (#14) | 依存 volume の単位 | sandbox コンテナ実行 | run=issue ごとの専用 volume + 全 run 共通のパッケージキャッシュ volume |
| Q4 (#18) | `blocked` / ループ上限超過で止まるとき、積んだコミットを CLI が push するか | sandbox, 人の確認手順 | 常に push してから終了。push しないと、`ai:ready` の付け直しで `prepareWorkspace` の `checkout -B` が未 push のコミットを捨て、人が push していれば `resume` 時の `syncBranch` も分岐で失敗する |
| Q5 (#3) | ループ回数のリセット/引き継ぎを request でどう表すか（K2） | 契約 | `RunRequest` に `resumeReason: "user_retry" \| "unblocked" \| "auto_retry"` か `loopStart` を追加。`blocked` への `resume` 回答は `unblocked`、それ以外の停止への `resume` 回答は `ai:ready` の付け直しと同じ `user_retry` に当たる。人の進め方の指示（`replies/` の `instructions`、[human-loop.md](human-loop.md)）を渡す項目も同時に決める |

## 既知の課題（コード調査で判明）
✅ は対応済み（内容は当時の記録）。

| ID | 内容 | 場所 | 対応案 |
|---|---|---|---|
| K1 (#4) ✅ | `baseBranch` が `"main"` 固定 | `orchestrator.ts`（dispatchReady / startRun） | `config.repo.baseBranch` を追加 |
| K2 (#3) | `ai:ready` 付け直し（ループをリセット）と blocked 解消後（引き継ぐ）がどちらも `mode: "resume"` で、sandbox が区別できない。自動再試行時のループ扱いも未定義 | `schema.ts` RunRequest | Q5 で契約を拡張し、`fake-sandbox` と e2e に反映 |
| K3 (#5) ✅ | `escalate`（needs-human）しても `state.json` の `status` が `running` のまま残るケースがある（cancelled、提案作成の失敗など）。再起動時に `recover()` が再開してしまう | `orchestrator.ts` handleExit / proposeBlockers | escalate 時に state を `done` にする。e2e を追加 |
| K4 (#6) ✅ | 再試行可否の判定が common の `isRetryable`（不明なら不可）とオーケストレーター（不明なら可）で異なる | `orchestrator.ts` handleExit / `schema.ts` | どちらかに統一し、オーケストレーターは `isRetryable` を使う |
| K5 (#25) | 提案コメント ID を `state.json` からしか復旧できない（`PROPOSAL_MARKER` は出力しているが未使用） | `proposal.ts` | [human-loop.md](human-loop.md) の実装でコメントを使わなくなるため、対応しない |
| K6 (#7) ✅ | フィクスチャの runId（`gh-123-...`）とオーケストレーターの runId（`issue-123`）の形式が違う | `packages/common/fixtures` | 形式を決めてフィクスチャを揃える |
| K7 (#24) | `preflight_blocked` イベントが未使用 | `schema.ts` | AI による事前点検（M3）で使う。不要なら削除 |
| K8 ✅ | `GitHubTracker.listByLabel` / `getLabelActor` がページングしない（100 件まで）。**セキュリティ上の問題あり**: イベントは古い順に返るため、101 件以上の issue では `getLabelActor` が最新ではなく古い `ai:approved` の付与者を返す。承認者でない人が付けた approved が、過去の承認者の名前で通り、`Approved-by:` も偽られる | `adapters/github.ts` | Link ヘッダーを辿って最終ページまで取得し、最新の付与者を使う。101 件以上のケースのテストを追加 |
| K9 ✅ | **セキュリティ**: issue 本文の `spec:` パスを検証せずに workDir と結合している。`../` で workDir の外を指せるため、ホスト上のファイルが提案 AI のプロンプトと公開の提案コメントに載り、承認時には `appendFileSync` でそのファイルに追記される | `orchestrator.ts`（spec 読み込み / 承認時の追記） | パスを解決して workDir 配下でなければ needs-human にする。[orchestrator.md](orchestrator.md) に制約を明記し、e2e を追加 |
| K10 (#33) | run 終了時（succeeded / loop_exceeded / failed）のラベル・コメント更新に失敗すると、伝え直されず `ai:running` のまま残る | `orchestrator.ts` handleExit | needs-human の `pendingEscalation` と同様に、未送信の結果を state に残して伝え直す。停止理由の記録は `stops/` が担う（[human-loop.md](human-loop.md)）。ラベルの再送はその実装の `pendingLabel` で扱うので、残るのは完了コメント（PR リンク）の再送 |
| K11 (#34) | JSON として壊れた `state.json` が 1 つあると `recover()` が例外になり起動できない。スキーマ不一致は黙って「state なし」扱いになる | `state.ts` loadState / listStates | 対象の run だけを止めて人に引き渡し、他の run は復旧する |

## マイルストーン

### M1: 契約の詰め・オーケストレーターの修正（sandbox 実装の前提）
- [ ] Q5 / K2: ループの扱いを契約に追加（`schema.ts`、JSON Schema、フィクスチャ、`fake-sandbox`、[contract.md](contract.md)） (#3)
- [x] K1: baseBranch の設定化 (#4)
- [x] K3: escalate 時の state 更新 + e2e (#5)
- [x] K4: 再試行判定の統一 (#6)
- [x] K8 / K9: 承認者チェックの回避と spec パス外参照の修正（セキュリティ）
- [x] K6: runId 形式の統一 (#7)
- [x] GitHub Actions（`pnpm install --frozen-lockfile && pnpm typecheck && pnpm test`） (#8)
- [x] 再試行の起動に失敗すると run が `ai:running` のまま止まる問題の修正（`startDueRetries`） (#9)
- [ ] K10: run 終了時の通知失敗の伝え直し (#33)
- [ ] K11: 壊れた `state.json` があっても起動できるようにする (#34)

### M2: sandbox CLI（`packages/sandbox`）— Q1〜Q4 を決めてから
仕様: [cli-spec.md](cli-spec.md)
- [ ] `run --request`: `RunRequest` で入力を検証し、`writeStatusAtomic` / `JsonlEventWriter` で出力。heartbeat、SIGTERM→130 (#12)
- [ ] スタック定義 `stacks/<name>/stack.yaml` のスキーマと `stacks list|validate` (#13)
- [ ] spec_analysis: 不明点を検出したら `blocked`（40）と `blockers[]` (#15)
- [ ] `resume`: `resolutions` を spec_analysis に注入し、承認済み仕様コミットから継続 (#16)
- [ ] test_impl → prod_impl → review（別セッション）のループ、`review_result` / `lastReview`、上限で `loop_exceeded`（20） (#17)
- [ ] コンテナ実行: clone マウント、depDirs への volume 重ね掛け（ロックファイルハッシュで再インストール判定）、キャッシュ volume、UID/権限、issue クローズ時の volume 削除 (#14)
- [ ] finalize（ホスト側）: push → Draft PR → `pushed` / `pr_created` (#18)
- [ ] `run --spec ... --stack ...`（人用）、`status`、`doctor` (#19)
- [ ] 契約適合テスト: e2e の `sandbox.command` を実 CLI に差し替えても通る (#20)

### M3: オーケストレーターの実運用化
- [ ] 人とのやり取りを `stops/` / `replies/` / `receipts/` に移す。スキーマ、停止の記録、回答の取り込み、状態ラベルの再送（`pendingLabel`）、再起動時の復旧、旧 `state.json` が残っていれば起動時にエラーにする確認、コメント承認の廃止、e2e（停止の記録と回答の適用それぞれの途中で落ちた場合を含む）（[human-loop.md](human-loop.md)） (#37)
- [ ] `proposer` の実体（`claude -p` を呼ぶ Node ラッパー。入出力は `src/adapters/command-proposer.ts`。結果はオーケストレーターが `stops/<stopId>.draft.json` に保存する） (#21)
- [ ] GitHub アダプタを実 API で検証（GHES は `repo.apiBase`） (#22)
- [ ] 早期 Draft PR（ブランチ作成時に開く） (#23)
- [ ] 事前点検の AI 化（現状は `spec:` 行・`stack:` ラベル・`blocked by #N` の規則ベース）。K7 (#24)
- [ ] K5: 対応不要。上記の `stops/` / `replies/` への移行が済んだら #25 を閉じる (#25)
- [ ] `approvers` の廃止。**上記の `stops/` / `replies/` への移行と同時か、その後に行う**（先に消すと、`ai:approved` を付けられる人なら誰でも承認できてしまう）。移行後に承認できるのは `runs/` に書ける人（[human-loop.md](human-loop.md)）。`Config` は未知のキーを黙って捨てるため、設定に残っていれば起動時にエラーにし、`config.example.json` からも消す。`runs/` の保持期間と掃除 (#26, #27)

### M4: 共通・運用（必要になったら）
- [ ] 各パッケージの README を整備（設計の詳細は docs/ へリンク）
- [ ] 配布が必要になったらビルドを追加（現状は TS ソース直参照 + tsx）
- [ ] 複数リポジトリ対応
