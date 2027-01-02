# 契約: オーケストレーター ⇔ sandbox CLI

正: `packages/common/src/schema.ts`（zod）。他言語向けに `packages/common/jsonschema/*.schema.json` を生成している。ファイルに書かれる JSON の形で、既定値のある項目は省け、知らない項目は受け付ける。項目どうしの関係（`loopStart` は `maxLoops` 以下など）は zod でだけ確かめる。サンプルは `packages/common/fixtures/`。

- 契約バージョン: `schemaVersion: 1`（`SCHEMA_VERSION`）。破壊的変更時に上げる（値を足す場合は例外で上げない。「[版が混ざっても壊さないための決まり](#版が混ざっても壊さないための決まり)」）。全ファイル・全イベントに入る。
- 日時はすべてオフセット付き ISO 8601。SHA は 7〜40 桁の小文字 16 進。
- `runId` の許容文字は `[A-Za-z0-9._-]+`。オーケストレーターは `issue-<N>`（N は issue 番号。例 `issue-123`）を使う。
  - issue ごとに固定で、再開・再試行でも変わらない。issue 番号から `runs/<runId>/state.json` を引いて進行状態を復元するため、日時などの可変の値は含めない。
  - 許容文字を `issue-<N>` に限定しないのは、人用の `run --spec` で別の runId を使えるようにするため。

## CLI の呼び出し
オーケストレーターは、設定 `sandbox.cli` のコマンドに次の引数を付けて起動する。別の実装に差し替えるときは、すべてに対応すること。

| 引数 | いつ | 終了コード |
|---|---|---|
| `run --request <path>` | run の起動 | 下記の契約どおり |
| `clean --output-dir <dir>` | issue が閉じた後の片付け。何度呼ばれてもよい | 0 = 完了。それ以外は失敗とみなし、後でやり直す |
| `doctor [--stack <name>]` | `snpa start --check` の点検。設定の `defaultStack` があれば `--stack` で渡し、無ければすべてのスタックを見る | 0 = 通った（標準出力の `注意` か `WARN` で始まる行は、注意として表示する）。それ以外は NG で、標準出力をそのまま表示する |

`clean` は、`status.json` があるのに読めなければ、実行中かどうかを確かめられないので、何も消さずに失敗する。`doctor` は、`run` と同じ環境変数で、起動した場所とは別のディレクトリで動かす。

`run` と `clean` は、カレントディレクトリは `outputDir`。対象リポジトリの中の設定ファイルが、ホストで動く CLI に影響しないようにするため。リポジトリの場所は、カレントディレクトリではなく `request.json` の `workdir` から取る。

## 1. 入力: `request.json`（`RunRequest`）
オーケストレーターが `<outputDir>/request.json` に書き、CLI に `run --request <path>` で渡す。起動のたびに上書きされる。

| 項目 | 型 | 説明 |
|---|---|---|
| `schemaVersion` | `1` | |
| `runId` | string | run の識別子。resume でも同じ値 |
| `mode` | `"new"` \| `"resume"`（既定 `new`） | resume は status.json / 作業ツリーを引き継ぐ |
| `issue` | `{ id?, title, url? }` | `id` は issue 番号。オーケストレーターは必ず渡す。人用の `run --spec` では無く、そのときコミットと PR に `(#N)` と `Closes #N` を書かない。`run --issue` では渡す |
| `specPath` | string | 指示書のパス（workdir からの相対 or 絶対） |
| `stack` | string | 技術スタック名（例 `node-nestjs`）。イメージ・フローの切替キー |
| `maxLoops` | int 1〜50 | 実装→レビューのループ上限 |
| `loopStart` | int 0〜`maxLoops`（既定 0） | 開始するループ番号。0 は最初から。1 以上なら、中断したそのループをやり直すところから続ける（下記） |
| `outputDir` | string | status / events 等の出力先。`setup` 済みの記録 `setup-hash` も置く。オーケストレーターは、作業ツリーの書きかけを捨てる前にこれを消し、`setup` をやり直させる |
| `workdir` | string | リポジトリのチェックアウト先 |
| `git.baseBranch` | string（既定 `main`） | |
| `git.branch` | string | 作業ブランチ（例 `ai/issue-123`）。オーケストレーターが作成済み |
| `git.baseSha` | SHA | 作成時点の base。resume 時のずれ検知用 |
| `git.draftPr` | bool（既定 `true`） | `false` なら、承認の後に普通の PR を作る |
| `github` | `{ owner, repo, apiBase }`（任意） | PR を作るリポジトリ。`apiBase` の既定は `https://api.github.com`。無ければ CLI は `GITHUB_NOT_CONFIGURED` で始める前に止める。トークンはここに書かず、環境変数 `GITHUB_TOKEN` で渡す |
| `resolutions[]` | `Resolution` | 承認済みのブロッカー解消（累積）。`{ blockerId, answer, approvedBy, specCommit? }` |
| `instructions` | string（任意） | 人が再開時に付けた進め方の指示。回答の `instructions` を、次の停止・仕切り直し・終了まで起動のたびに渡す（[human-loop.md](human-loop.md)） |

### ループ番号の引き継ぎ（`loopStart`）

| 起動のきっかけ | `mode` | `loopStart` |
|---|---|---|
| 新規 | `new` | 0 |
| 人の仕切り直し（`ai:ready` の付け直し） | `resume` | 0 |
| ブロッカー解消後の再開、自動再試行、オーケストレーターの再起動後の復旧 | `resume` | 前回の `status.loop.current` |

- 決めるのはオーケストレーター。CLI は `status.prev.json` から推測せず、この値に従う。人用の `run --spec` では、request を組み立てる側として CLI が決める（[human-cli.md](human-cli.md)）。
- 前回の attempt が `status.json` を書かずに落ちたときは、最後に分かっているループ番号を使う。
- `maxLoops` を超える値は `maxLoops` に丸める。

## 2. 出力: `status.json`（`Status`）
CLI が書く現在状態。**常に原子的に上書き**（tmp に書いて rename。`writeStatusAtomic`）。読み手は `loadStatus`（無ければ `null`。読めない・壊れている・契約違反なら、理由を持つ `StatusUnreadableError`）。表示だけに使う `readStatus` は、どちらも `null`。「読めない」を「無い」と扱って、結果を決めたり、消したり、上書きしたりしない。

| 項目 | 説明 |
|---|---|
| `state` | `running` / `succeeded` / `failed` / `loop_exceeded` / `blocked` / `cancelled` |
| `phase` | `spec_analysis` / `test_impl` / `prod_impl` / `review` / `finalize` / `null` |
| `loop` | `{ current, max }` |
| `branch`, `headSha`, `pushedSha` | HEAD と push 済み SHA を区別する |
| `pr` | `{ url, number }` \| null。承認の前に開くので、`succeeded` 以外でも入る |
| `blockers[]` | `state=blocked` のときの確認事項（下記） |
| `lastReview` | `{ verdict: approve\|changes_requested, openFindings, summary }` \| null。loop_exceeded 時に人が見る |
| `startedAt` / `updatedAt` / `finishedAt` | |
| `heartbeatAt` | running 中は定期更新（約 30 秒ごと） |
| `exitCode` | 終了時の終了コード |
| `error` | `{ code, message, retryable }` \| null。`code` が `TOKEN_IN_COMMIT`（コミットする内容に認証情報があった）なら、オーケストレーターも作業ブランチを push しない |
| `artifacts` | `{ eventsLog: "events.jsonl", reportMd? }`（outputDir 相対） |

### Blocker
| 項目 | 説明 |
|---|---|
| `id` | run 内で一意、`[A-Za-z0-9._-]+`（回答との対応付けに使う） |
| `kind` | `spec_ambiguity` / `missing_dependency` / `missing_info` / `other` |
| `question` | 人に確認したい内容 |
| `evidence` | 根拠（指示書の該当箇所、コード位置） |
| `impact` | 未解決のまま進めた場合の影響 |
| `options[]` | `{ label, description }` AI が置いた仮定の選択肢（確定ではない） |

## 3. 出力: `events.jsonl`（`RunEvent`）
CLI が追記する 1 行 1 JSON。共通項目 `schemaVersion, runId, seq, ts`。`seq` は run 内で 0 始まりの単調増加で、**attempt をまたいでも継続**する（`JsonlEventWriter` が既存行数から再開）。

| type | 追加項目 |
|---|---|
| `run_started` | `stack`, `maxLoops` |
| `phase_started` | `phase`, `loop` |
| `phase_finished` | `phase`, `loop`, `ok`, `durationMs` |
| `tests_ran` | `loop`（0 は実装を始める前の確認）, `ok`（テストのコマンドの終了コードが 0 か）, `command?`（実行したコマンド）, `exitCode?` / `timedOut?`（失敗の理由。終了コードか時間切れ）, `passed?`, `failed?`（件数。数えられる実装だけが入れる）。テストの結果は、このイベントだけで伝える（`log` には出さない） |
| `review_result` | `loop`, `verdict`, `openFindings`, `summary` |
| `blocked` | `blockerIds[]` |
| `spec_commit` | `sha`, `files[]`, `blockerIds[]`（仕様修正コミット。実装コミットとは分ける） |
| `pushed` | `branch`, `sha` |
| `pr_created` | `url`, `number` |
| `log` | `level`, `message` |
| `error` | `error: { code, message, retryable }` |
| `run_finished` | `state`, `exitCode` |

読み手は `parseEventsJsonl`（不正行は例外にせず `errors[]` に集める）。

## 4. `orchestrator-events.jsonl`（`OrchestratorEvent`）
オーケストレーターが `runs/<runId>/` に書く別ファイル。**単一ライター原則**のため sandbox の events.jsonl とは混ぜない。

| type | 追加項目 | 発生タイミング |
|---|---|---|
| `branch_created` | `branch`, `baseSha` | 新規着手時 |
| `stop_recorded` | `stopId`, `kind` | 停止を `stops/` に記録 |
| `draft_started` | `stopId`, `round`, `expiresAt` | 回答案を作り始めた（再起動後の作り直しも）。`expiresAt` は開始時刻 + `proposer.timeoutMs` で、これを過ぎたら作成中とみなさない |
| `draft_written` | `stopId`, `round` | 回答案を書いた（`round` は往復の回数） |
| `draft_failed` | `stopId`, `message` | 回答案の作成に失敗（停止は残る） |
| `reply_accepted` | `replyId`, `stopId`, `action`, `repliedBy` | 回答を適用 |
| `reply_rejected` | `replyId`, `stopId?`, `reason` | 回答を却下 |
| `proposal_round_limit` | `round` | 往復の上限超過（回答案を作らずに停止） |
| `resumed` | `fromSha` | 仕様コミット後の再開 |

`snpa status` の一覧と `snpa watch` は、回答案の状況を添えるためにこのファイルを読む（`readOrchestratorEvents`。不正行は飛ばし、ファイルを読めなければ空にする）。

## 5. 終了コードと状態

| 終了コード | 定数 | state | オーケストレーターの扱い |
|---|---|---|---|
| 0 | `succeeded` | succeeded | `ai:review` |
| 10 | `failed_retryable` | failed | 再試行（上限まで）。ただし `status.error.retryable: false` なら再試行しない |
| 20 | `loop_exceeded` | loop_exceeded | `ai:loop-exceeded`（人判断） |
| 30 | `failed_fatal` | failed | 再試行しない → `ai:failed` |
| 40 | `blocked` | blocked | 回答案を提案 → `ai:blocked` |
| 130 | `cancelled` | cancelled | `ai:needs-human` |
| その他 | — | failed | 再試行（上限まで）。`status.error.retryable: false` のときだけ再試行しない（status.json が無い・不正でも再試行する） |

**判定規則**: 終了コードはプロセス監視用の一次判定。`status.json` が最終状態（`running` 以外）を示していれば **status.json を正**とし、そうでなければ `stateFromExitCode` で決める。

ただし、終わった run の `status.json` が**あるのに読めなければ**、終了コードでは決めない。作業ブランチを push せず（`TOKEN_IN_COMMIT` かどうかを確かめられないため）、自動の再試行もせず、`resume` できる `needs_human` の停止にする。オーケストレーターの再起動後の復旧で、実行中だった run に読めない `status.json` が残っているときも、sandbox を再開せず同じように止める。issue が閉じていれば、停止は作らず、理由をログに出して終える。

**再試行可否**: common の `isRetryable` で判定する。failed のうち、終了コードが 30 でなく、`status.error.retryable` が `false` でなければ再試行する（不明なら再試行する）。無応答で止めた場合は、この判定によらず再試行する。ただし、`status.json` があるのに読めなければ再試行せず、無応答と読めない理由を出して `needs_human` で止める。

## 6. CLI 側の義務（契約上）
- `status.json` は原子的に書く。running 中は `heartbeatAt` を約 30 秒ごとに更新する（オーケストレーターは status.json / events.jsonl の mtime で無応答を検知する。既定 5 分）。
- SIGTERM（SIGINT、SIGHUP も同じ）を受けたらコンテナを止め、`cancelled` を書いて 130 で終了する（猶予後 SIGKILL される。既定 10 秒）。
- 秘密情報をログ・イベントに出さない。
- `blocked` で止まるときは `blockers[]` を 1 件以上入れる（空だとオーケストレーターは needs-human に回す）。
- `status.loop.current` は `loopStart` から始める。
- `resume` では `resolutions` を反映した仕様（承認コミット済み）から作業を続ける。`loopStart` が 1 以上なら、仕様分析は済んでいるものとして省いてよい。
- `blockers[].id` に、回答済みの `resolutions[].blockerId` を使わない。

## 7. 変更手順

### 版が混ざっても壊さないための決まり
読む側と書く側の版は混ざりうる（`snpa start` と、差し替えた CLI や別に入れた `snpa`）。

- 足してよいのは、**省ける項目**（古い読み手は無視する）と、**イベントの種類**（古い読み手はその行を飛ばす）
- `phase`、`state`、`kind` などの**値を足すのは破壊的な変更**。古い読み手は、そのファイル全体を読めなくなる。**読む側を先に公開し、その後で書く側を公開する**
- 値を足すときは、例外として `SCHEMA_VERSION` を上げない。`SCHEMA_VERSION` を上げると、今ある停止や回答も読めなくなる

### 手順
1. `schema.ts` を変更（後方互換が無いなら `SCHEMA_VERSION` を上げる。値を足すだけなら、上の決まりのとおり上げない）
2. `pnpm gen:jsonschema`（忘れると `jsonschema.test.ts` が失敗する）→ `fixtures/` と `scripts/validate-fixtures.ts` を更新
3. `fake-sandbox.ts` と本ドキュメントを更新
4. `pnpm typecheck && pnpm test`
