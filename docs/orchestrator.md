# オーケストレーター設計

実装: `packages/orchestrator`。エントリは `src/main.ts`、本体は `src/orchestrator/orchestrator.ts` の `Orchestrator`。

## 起動
```bash
GITHUB_TOKEN=... pnpm --filter @agent-sandbox/orchestrator start <config.json>
```
`main.ts` は config を検証し、依存（`GitHubTracker` / `CommandProposer` / `GitOps` / `ProcessRunner`）を組み立てて `recover()` → `tick()` を `pollIntervalMs` ごとに回す。SIGINT/SIGTERM で子プロセスを止め 3 秒後に終了（止めた run は次回起動時の `recover()` で再開）。

## Issue の書き方（人の入力）
- 本文に `spec: <指示書のパス>` の行（`parseSpecPath`）。リポジトリ内の相対パスに限る。絶対パス、`..` でリポジトリの外に出るもの、`.git` 配下は needs-human（`isSafeSpecPath`）。読み書きの直前にも、シンボリックリンク（リンク切れを含む）経由で外を指していないかを realpath で確認する（`resolveSpecFile`）。外を指していれば提案 AI に渡さず needs-human
- ラベル `stack:<名前>`（無ければ `config.defaultStack`）
- `blocked by #N`（N が open の間は着手しない。`parseDependencies`）
- 着手させるときに `ai:ready` を付ける

## tick の処理順
1 回の `tick()` は次を順に実行し、何か処理した件数を返す（0 なら静か）。

1. **flushEscalations**: 前回までに伝えられなかった needs-human を伝え直す（下記）。続けて、起動時に `state.json` を読めなかった run を引き渡す（`escalateUnreadableRuns`、「`state.json` を読めないとき」）。
2. **drainFinished**: 終了した子プロセスの結果を振り分ける（`handleExit`）。shutdown で止めたもの（`cancelledByUs`）は何もしない。
3. **startDueRetries**: 再試行待ちのうち時刻が来たものを `resume` で再起動（同時実行数の範囲内）。`ai:needs-human` が付いている issue は再開せず、state を `done` にする。起動の失敗も再試行として数える（下記）。
4. **processApprovals**: `ai:blocked` かつ `ai:approved` の issue を承認処理する。
5. **dispatchReady**: `ai:ready` の issue を事前点検し、空きがあれば起動する。

## ラベル遷移

```mermaid
stateDiagram-v2
  [*] --> ready: 人が付ける
  ready --> running: 事前点検OK・起動
  ready --> needs_human: spec/stack 不足・workspace準備失敗
  running --> review: succeeded
  running --> loop_exceeded: loop_exceeded
  running --> failed: failed（再試行不可、または再試行上限。無応答も含む）
  running --> running: failed（再試行可。無応答も含む）
  running --> blocked: blocked（回答案を投稿）
  running --> needs_human: cancelled / 提案失敗 / 提案往復上限
  running --> needs_human: 再試行の起動失敗が上限に到達
  blocked --> needs_human: 承認内容の反映に失敗
  blocked --> running: 人が回答を編集し approved（承認者チェックOK）
  blocked --> blocked: 権限なし・回答空 → approved を外す
  loop_exceeded --> ready: 人が付け直す
  failed --> ready: 人が付け直す
  needs_human --> ready: 人が付け直す
  review --> [*]
```

`moveTo` は状態ラベルを常に 1 つに揃える（他の状態ラベルは外す）。ラベル名は `config.labels` で変更可能（既定は `ai:*`）。

### needs-human への引き渡し（escalate）
1. 既存の `state.json` があれば `status` を `done` にし、理由を `pendingEscalation` に書く。先に行うので、この後のラベル変更に失敗しても再起動時に run は再開されない
2. ラベルを `ai:needs-human` にし、理由をコメントする。終わったら `pendingEscalation` を消す
3. 2 に失敗したら、次の tick の `flushEscalations` でやり直す（再起動後は `recover()` が `pendingEscalation` を拾う。state がまだ無い run はメモリ上だけで持つ）。その間に人が `ai:ready` を付けていれば取りやめ、`dispatchReady` に任せる

人が `ai:ready` を付け直すと、残っている state から **resume** する。

## run の内部状態（`state.json` / `RunStateFile`）

| 項目 | 説明 |
|---|---|
| `status` | `running` / `retry_wait` / `awaiting_approval` / `done` |
| `retries`, `retryAt` | 再試行回数と次回時刻 |
| `loopStart` | 次の起動で `request.loopStart` に渡すループ番号（[contract.md](contract.md)） |
| `round` | ブロッカー提案の往復回数 |
| `proposalCommentId` | 承認待ちの提案コメント |
| `blockers` | 承認待ちのブロッカー |
| `resolutions` | 承認済み解消内容（累積し、再開のたびに request に入れる） |
| `pendingEscalation` | トラッカーにまだ伝えられていない needs-human の理由 |
| `branch`, `baseSha`, `specPath`, `stack`, `issueId`, `issueNumber` | |

### `state.json` を読めないとき
JSON の破損・スキーマ不一致・読み取り失敗は「state なし」と区別する（`loadState` が `StateUnreadableError` を投げる）。その run だけを needs-human に引き渡し、他の run は続ける。壊れたファイルは上書きせずに残し、場所と理由をコメントする。

| 見つけた時点 | 処理 |
|---|---|
| 起動時（`recover`） | ログに残し、次の tick で issue を確認する。open で `ai:running` か `ai:blocked` が付いていれば引き渡す。完了済みの issue への通知や、再起動のたびの重複コメントを避けるため、それ以外はログだけ。issue を取得できなければ次の tick でやり直す。`issue-<N>` 以外のディレクトリもログだけ |
| 着手時 | 新規扱いにせず、workspace を準備する前に引き渡す |
| 再試行時・承認時 | 引き渡す |
| run の終了時 | 終了結果（あれば PR の URL も）を添えて引き渡す。`state.json` が無くなっていた場合も同じ |

人がファイルを修復して `ai:ready` を付け直すと resume する。修復できなければ別の場所に移すと新規になる（`resolutions` は引き継がれない）。

## 着手（dispatchReady）
1. `running` / 再試行待ちにある run、`ai:blocked` 併記の issue は除外
2. 事前点検（規則ベース）: spec 行・stack が無い、または spec パスが不正（上記）なら needs-human。`blocked by #N` が open ならスキップ（ラベルは ready のまま）
3. `GitOps.prepareWorkspace`: clone → fetch → 作業ブランチをリモートから再利用 or base から作って push
4. 既存 state があれば（= 人が付け直した。読めない場合は 3 の前に needs-human）`syncBranch` で人の push を取り込み、`retries`・`round`・`loopStart` を 0 に戻して **resume**。無ければ `branch_created` を記録して **new**
5. `startRun`: `RunRequest` を組み立て、state を `running` にし、ラベルを `ai:running` にして `ProcessRunner.start`

## 終了時の振り分け（handleExit）
状態の決定: 無応答で止めた → `failed`。`status.json` が `running` 以外 → その state。それ以外 → `stateFromExitCode`。

| state | 処理 |
|---|---|
| succeeded | state `done`、`ai:review`、PR URL をコメント |
| loop_exceeded | state `done`、`ai:loop-exceeded`、`lastReview` の要約とブランチをコメント |
| blocked | 回答案の提案（下記） |
| cancelled | state `done`、needs-human |
| failed | 再試行可能なら `retry_wait`（バックオフ `retryBackoffMs × 2^(retries-1)`、上限 `maxRetries`）。不可なら `done` + `ai:failed` + 理由と `cli.log` の場所をコメント |

再試行可否: 無応答なら常に可。それ以外は common の `isRetryable`（終了コードが 30 でなく、`status.error.retryable` が `false` でなければ可。不明なら可）。

### 再試行の起動に失敗したとき（startDueRetries）
issue の取得、`syncBranch`、起動（`startRun`）のどれかに失敗したら、これも 1 回の再試行として `retries` に数え、同じバックオフで `retry_wait` に戻す。`retries` が `maxRetries` に達していれば needs-human に引き渡す。`recover()` で拾った run も同じ。1 件の失敗で他の run の処理は止めない。

## 無応答検知（ProcessRunner）
- `monitorIntervalMs`（既定 1 秒）ごとに `out/status.json` と `out/events.jsonl` の mtime を見て、最終更新から `stallTimeoutMs`（既定 5 分）経過で SIGTERM、`killGraceMs`（既定 10 秒）後に SIGKILL。
- 起動前に前回の `status.json` を `status.prev.json` へ退避する（前回の最終状態を誤読しないため）。
- 子プロセスの stdout/stderr は `out/cli.log` に追記。環境変数 `AGENT_SANDBOX_RUN_ID` を渡す。

## ブロッカー解消フロー

> この節は現在の実装（issue コメント + `ai:approved`）の説明。`stops/` / `replies/` のファイルに置き換えることが決まっている（[human-loop.md](human-loop.md)）。

```mermaid
sequenceDiagram
  participant S as sandbox
  participant O as orchestrator
  participant P as proposer
  participant H as 人
  participant G as GitHub
  S->>O: exit 40 + status.blockers[]
  O->>P: { issue, blockers, specText }
  P-->>O: [{ blockerId, answer, rationale }]
  O->>G: 提案コメント投稿・ai:blocked
  H->>G: コメントの ~~~answer を編集し ai:approved
  O->>G: ラベル付与者を確認（approvers）
  O->>O: 回答を読み戻し（空があれば差し戻し）
  O->>G: 仕様に「確定事項」追記 → commit (docs(spec), Approved-by) → push
  O->>S: resume（resolutions 付き）
```

- **提案**（`proposeBlockers`）: `round + 1 > maxProposalRounds` なら `proposal_round_limit` を記録し needs-human。proposer に指示書本文を渡して回答案を作り、`renderProposal` でコメントを投稿、state を `awaiting_approval` に。
- **提案コメントの形式**: 先頭に `<!-- ai-orchestrator:proposal run=<runId> round=<n> -->`。ブロッカーごとに `### blocker:<id>`、質問・根拠・影響・選択肢・AI の見立て、`~~~answer` ブロック（人が編集する欄）。
- **承認**（`processApprovals`）:
  1. `approvers` が空でなければ、`ai:approved` を最後に付けたユーザー（`getLabelActor`）が含まれるか確認。含まれなければラベルを外してコメント
  2. `parseAnswers` でコメントの最新本文から回答を読む。空の回答があればラベルを外して差し戻し
  3. `syncBranch` → 仕様ファイル末尾に `renderSpecAddendum`（`## 確定事項（Issue #N / 承認: X）`）を追記 → `docs(spec): resolve blockers for issue #N` + `Approved-by:` / `AI-Proposed: true` でコミット → push
  4. `resolutions` に追加し、`proposal_approved` / `resumed` を記録して **resume** で再起動
  5. 3〜4 の途中で失敗したら state を `done` にして needs-human

## 再起動復旧（recover）
`listStates` で全 `state.json` を読み（読めないものは分けて扱い、他の run の復旧を止めない。上記）、`running`（プロセスは失われている）は即時、`retry_wait` は `retryAt` で再試行キューに積む。`awaiting_approval` はラベルで拾われるので何もしない。`done` は再開しない（`pendingEscalation` が残っていれば needs-human を伝え直すだけ）。

## 設定（`Config`）

| キー | 既定 | 説明 |
|---|---|---|
| `repo.owner` / `repo.name` | 必須 | |
| `repo.cloneUrl` | 必須 | URL またはローカルパス |
| `repo.baseBranch` | `main` | 作業ブランチの起点（request.git.baseBranch）。空文字は不可 |
| `repo.apiBase` | `https://api.github.com` | GHES 用 |
| `runsRoot` | 必須 | |
| `sandbox.command` | 必須 | `{request}` を request.json のパスに置換 |
| `sandbox.stallTimeoutMs` / `killGraceMs` / `monitorIntervalMs` | 300000 / 10000 / 1000 | |
| `proposer.command` / `timeoutMs` | （main では必須）/ 300000 | stdin JSON → stdout JSON 配列。`claude -p` を使うなら `src/claude-proposer.ts`（下記「差し替え可能なポート」） |
| `labels.*` | `ai:ready` 等 | |
| `concurrency` | 3 | 同時実行数 |
| `pollIntervalMs` | 30000 | |
| `defaultStack` | なし | |
| `maxLoops` | 5 | request.maxLoops |
| `maxRetries` / `retryBackoffMs` | 2 / 60000 | |
| `maxProposalRounds` | 3 | |
| `approvers` | `[]`（制限なし） | |
| `git.userName` / `userEmail` | `agent-orchestrator` / `agent-orchestrator@localhost` | 仕様コミットの作者 |

例: `packages/orchestrator/config.example.json`

## 差し替え可能なポート（`ports.ts`）
- `Tracker`: `listByLabel` / `getIssue` / `addComment` / `getComment` / `setLabels` / `getLabelActor`。実装は `GitHubTracker`（REST、モック fetch でのみ検証）。一覧系（`listByLabel` / `getLabelActor` のイベント）は Link ヘッダーの `rel="next"` を辿って全ページ取得する。イベントは古い順なので、1 ページ目だけでは最新の付与者を取れない。100 ページを超えたとき、または API と別オリジンの URL を指されたときは例外にする（トークンを外に送らない）
- `Proposer`: `propose({ issue, blockers, specText }) → BlockerProposal[]`。実装は `CommandProposer`（外部コマンド）。
  - 同梱のコマンド `src/claude-proposer.ts` は、ホストの `claude -p` で回答案を作る。認証はホストの `claude` のログイン状態や環境変数に従う。`command` の相対パスは `packages/orchestrator`（`pnpm ... start` の実行場所）から見たもの
  - 引数: `--model <名前>`（任意）、`--timeout-ms <ms>`（既定 240000。`proposer.timeoutMs` より短くする。先に外側で止めると `claude` のプロセスが残る）、`--claude-bin <パス>`（既定 `claude`）
  - issue と仕様の本文は信頼できない入力なので、ツール・MCP・ユーザー設定を使わせず、空の一時ディレクトリで動かし、GitHub のトークンを環境変数から除く
  - 出力に全ブロッカーがちょうど 1 回ずつ無ければ失敗とする。妥当な案を出せないブロッカーは `answer` を空にし、人が埋める
- `SandboxRunner`: `start(req) → RunHandle`。実装は `ProcessRunner`。

## テスト
- `test/unit.test.ts`: 提案コメントの render/parse、issue 本文の解釈、spec パスの検証、GitHubTracker（モック fetch、ページング含む）
- `test/e2e.test.ts`: 実 git（bare リポジトリ）・実プロセス・`fake-sandbox.ts`・`FakeTracker`/`FakeProposer` で、正常系、main 以外の baseBranch、ループ超過、ブロッカー承認（権限なし却下含む）、空回答、再試行、無応答、依存、spec 不足、spec パスの外部参照（`..` / `.git` / シンボリックリンク）、同時実行数、再起動復旧、needs-human にした run が再起動で再開しないこと、再試行の起動失敗、壊れた `state.json` を検証
- 偽 CLI は issue タイトルの `[ok|loop|blocked|blocked_empty|cancelled|flaky|crash|fatal10|stall|loop_blocked|loop_crash]` で挙動を切り替える
- `test/claude-proposer.test.ts`: `claude -p` のラッパー（偽の `claude`。出力の検証、異常終了、タイムアウト、トークンを渡さないこと）
