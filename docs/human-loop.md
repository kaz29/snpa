# 人とのやり取り（stops / replies）

> **状態: 実装済み（試験用リポジトリで確認済み）**。方針は [decisions.md](decisions.md) の D4・D8・D9。
>
> 形式の正は `packages/common/src/human-loop.ts`（zod）、読み書きは `human-loop-io.ts`。JSON Schema は `packages/common/jsonschema/`、サンプルは `packages/common/fixtures/`。

## 目的
run が止まったときの質問・回答案・回答を、issue ではなくファイルでやり取りする。issue は依頼と結果だけを読める状態に保つ。
将来の `factory inbox`（停止中の run の一覧）と `factory assist`（回答の作成支援）は、このファイルを読み書きする。

## 実装状況
この文書のとおり実装済み。偽 sandbox を使い、github.com の試験用リポジトリで停止 → 回答 → 再開を確認した（#37）。本物の sandbox と Claude の組み合わせも、質問で停止 → 回答案で回答 → 再開までを確認した（2026-12-28、`@snpa/cli` 0.1.0）。GHES（#89）は未確認。

`factory` コマンドができるまでは `snpa reply`（`packages/orchestrator/src/reply.ts`）で回答する（[README](../packages/orchestrator/README.md)）。AI の書いた文を表示するので、エラーも含めて、端末の表示を操作する制御文字、双方向制御文字、端末に見えない文字（ゼロ幅の文字、タグ文字、余分な異体字セレクターなど）は取り除く。保存する回答と `instructions` からも同じ文字を取り除くので、見た文と、仕様に反映される文は同じになる。AI の文は字下げし、別の質問があるように見せられないようにする。

### 一覧の表示
`snpa reply <runsRoot>` は、未解決の停止を run ごとに次の順で出す（組み立ては `packages/orchestrator/src/reply-view.ts`）。

1. 見出し（runId、停止の番号、質問の件数）、停止の種類、停止の説明
2. 質問ごとに、「質問 1/2」と質問の ID を入れた区切り線。中は、質問 → 選択肢 → 回答案と理由 → 影響 → 根拠。空の項目は出さない
3. 最後の回答の状態
4. 「答えるには」: そのまま貼って使えるコマンド。`<回答>` だけを書き換える。回答の `` ` `` や `$` をシェルが展開しないように、単一引用符で囲んで出す（回答の中の `'` は `'\''` と書く）。`allowedActions` に無い回答は出さない。`--use-draft` だけのコマンドは、すべての質問に空でない回答案があるときだけ出す

- 0〜4 桁目から始まる行は、CLI の出す区切り線、見出し、項目名、選択肢の番号、コマンドだけにする。停止の説明、質問、回答案は 6 桁目から、「理由:」「影響:」「根拠:」の文の続きは 6 桁目、選択肢の名前の続きと説明は番号の後の文の位置に揃える。
- 端末では、端末の幅で折り返し（全角は 2 桁。コマンドは折り返さない）、色を付ける: run の見出しと質問は太字、区切り線は黄、回答案の見出しは緑、理由・影響・根拠は灰色、却下された回答と読めない停止の記録は赤。
- 端末でなければ、色を付けず、折り返さない。`NO_COLOR` があれば、端末でも色を付けない。
- 幅の数え方は、罫線などの曖昧幅の文字を 1 桁とする。曖昧幅を 2 桁で出す設定の端末での表示は未確認。

## 前提
- 回答するのは、`runs/` のあるマシンに入れる人だけとする。GitHub 上（スマホアプリなど）からの回答・承認はできない。
- 回答の経路はファイルに一本化する。コメントと `ai:approved` による承認は廃止する。

## ファイル
ディレクトリごとに書き手を 1 つに固定する。

```
runs/issue-<N>/
  state.json                 # オーケストレーターの内部状態。factory は読み書きしない
  orchestrator-events.jsonl
  work/
  out/                       # sandbox の出力（変更なし）
  stops/                     # agent → factory（書き手: オーケストレーター）
    001.json                 #   停止の内容
    001.draft.json           #   AI の回答案（できた時点で追加）
    001.closed.json          #   停止が解決した記録。無ければ未解決
  replies/                   # factory → agent（書き手: factory）
    001.json                 #   人の回答
  receipts/                  # agent → factory（書き手: オーケストレーター）
    001.json                 #   replies/001.json の処理結果。無ければ未処理
```

- factory が読むのは `stops/` / `replies/` / `receipts/` だけ。一覧に必要な情報はすべてここに置く。
- 書いたファイルは変更も上書きもしない。同じディレクトリの一時ファイル（名前は `.` で始める）に書き切り、`link()` で正式な名前を付けてから一時ファイルを消す。rename は既存のファイルを上書きするので使わない。
- `link()` が `EEXIST` で失敗したら、回答は次の連番でやり直す。
- 連番は 001 から始まる 3 桁以上の数字で、1000 以降は桁を増やす。順序は数値で比べる。不正なファイルや、`draft` / `closed` だけが残った番号も使用済みとして数え、再利用しない。
- 読み手は `<連番>.json` / `<連番>.draft.json` / `<連番>.closed.json` 以外の名前を無視する。
- 不正なファイルが 1 つあっても、他のファイルは読む。中身の `stopId` / `replyId` がファイル名と違うものも不正とする。`closed.json` は、中身が壊れていても解決済みとみなす。
- 「`kind=blocked` では必須」のような条件付きの必須は zod でだけ検証し、JSON Schema には出ない。JSON Schema だけで検証する読み書きの実装は、下の表の条件も自分で確かめる。
- 停止の内容と回答案を分けるのは、回答案の作成を待たずに停止を一覧へ出し、作成に失敗しても人が回答できるようにするため。
- sandbox は `stops/` / `replies/` / `receipts/` を読み書きしない。オーケストレーターが検証し、`request.json` に入れて渡す（D3 の境界は変えない）。

### `stops/<stopId>.json`

| 項目 | 説明 |
|---|---|
| `schemaVersion`, `runId`, `stopId`, `createdAt` | `stopId` は run 内の連番 |
| `uid` | UUID。`runs/` を掃除して連番が 001 に戻っても、過去の停止と区別するため |
| `kind` | `blocked` / `loop_exceeded` / `failed` / `needs_human` |
| `message` | 停止理由 |
| `allowedActions[]` | この停止に使える `action`（「停止の種類と回答の効果」の表） |
| `blockers[]` | 質問（[contract.md](contract.md) の `Blocker`）。`kind=blocked` では 1 件以上が必須 |
| `lastReview`, `error` | sandbox の `status.json` にあれば写す |

- 自動再試行で続ける失敗と、成功では作らない。
- 提案の往復が上限（`maxProposalRounds`）に達したときと、回答案の作成に失敗したときも `kind=blocked` のままとし、人は質問を見て回答できる。上限のときは回答案を作らず、その旨を `message` に書く。
- sandbox が `blocked` を返したのに `blockers[]` が空なら `kind=needs_human` とする。`cancelled` も `needs_human`。
- `spec:` の行の誤りなど着手前の停止でも作る。このとき `state.json` はまだ無いことがある。

### `stops/<stopId>.draft.json`

| 項目 | 説明 |
|---|---|
| `schemaVersion`, `stopId`, `createdAt` | |
| `proposals[]` | `{ blockerId, answer, rationale }`。推測を含む提案であり、確定ではない |

`blocked` 以外の停止に対する回答案の形式は未決（#21 で決める）。

### `stops/<stopId>.closed.json`

| 項目 | 説明 |
|---|---|
| `schemaVersion`, `stopId`, `closedAt` | |
| `reason` | `resumed`（回答で再開）/ `aborted`（回答で中止）/ `restarted`（`ai:ready` で仕切り直し）/ `superseded`（新しい停止に置き換わった）/ `issue_closed`（issue が閉じられた） |
| `replyId` | `resumed` / `aborted` のとき、適用した回答の連番 |

`factory inbox` は、このファイルが無い停止を未解決として一覧に出す。

### `replies/<replyId>.json`

| 項目 | 説明 |
|---|---|
| `schemaVersion`, `runId`, `createdAt` | `replyId` はファイル名の連番 |
| `stopId` | どの停止への回答か |
| `action` | `resume` / `abort` |
| `answers[]` | `{ blockerId, answer }`。`blocked` の再開では全ブロッカー分が必須 |
| `instructions` | 進め方の指示（任意）。仕様の変更は仕様ドキュメントに書く |
| `repliedBy` | 回答者。自己申告であり、認証ではない。`[A-Za-z0-9._@-]` の 1〜64 文字（コミットの trailer に入れるため、改行や空白は不可） |

### `receipts/<replyId>.json`

| 項目 | 説明 |
|---|---|
| `schemaVersion`, `replyId`, `processedAt` | |
| `stopId` | 回答から読み取れたとき |
| `result` | `accepted` / `rejected` |
| `reason` | `rejected` の理由。人が直せるように書く |

`factory inbox` は、未解決の停止への最新の回答が `rejected` なら「要再回答」として理由を表示する。`stopId` を読み取れなかった却下は、その run の未解決の停止と一緒に表示する。

### `state.json` に加える項目
factory は読まない。再起動しても失われないように、次の項目を加える。

| 項目 | 説明 |
|---|---|
| `currentStopId` | 最後の停止 |
| `lastClosed` | `{ stopId, reason, replyId }`。最後に解決した停止 |
| `pendingLabel` | `{ label, since }`。issue にまだ反映できていない状態ラベルと、それを決めた時刻。`label` は「すべて外す」も表せるようにする（「状態ラベルの更新」） |
| `instructions` | 適用した回答の `instructions`。次の停止を記録したとき、`ai:ready` で仕切り直したとき、run が終わったときに消す |

## 流れ

```mermaid
sequenceDiagram
  participant S as sandbox
  participant O as orchestrator
  participant F as runs/（ファイル）
  participant H as 人（factory）
  participant G as GitHub
  S->>O: 終了（blocked など）
  O->>F: stops/001.json
  O->>F: state.json（waiting_human, pendingLabel）
  O->>G: 状態ラベルを更新
  O->>F: stops/001.draft.json（AI の回答案）
  H->>F: stops を読み、replies/001.json を書く
  O->>F: tick で replies を読み、検証
  alt 不正な回答
    O->>F: receipts/001.json（rejected と理由）
    H->>F: 理由を読み、replies/002.json を書く
  else 有効な回答
    O->>G: 作業ブランチを同期し、仕様への追記を commit（Approved-by, Reply-Key）・push
    O->>F: state.json（確定点。instructions, pendingLabel を含む）
    O->>F: receipts/001.json（accepted）、stops/001.closed.json
    O->>G: 状態ラベルを更新
    O->>S: resume（request.json に回答を入れる）
  end
```

## 停止の種類と回答の効果

| 停止 | `resume` | `abort` |
|---|---|---|
| `blocked` | `answers[]` が全件必要。ループ・再試行・提案の往復の回数を引き継いで再開 | 可 |
| `loop_exceeded` / `failed` / `needs_human`（着手後） | `answers[]` は不要。3 つの回数をすべて 0 に戻して再開 | 可 |
| 着手処理中の `needs_human`（spec / stack の不足、workspace の準備失敗） | 不可。issue などを直して `ai:ready` を付け直す | 可 |
| `state.json` が無い・読めないための `needs_human` | 不可。ファイルを直して `ai:ready` を付け直す | 可 |

- `resume` すると `ai:running` になる。
- `abort` は sandbox を起動せずに run を終える。state があれば `done` にし、状態ラベル（`ai:*`）をすべて外す。issue は open のままにし、ブランチと `runs/` は残す。後から `ai:ready` を付ければ仕切り直せる。
- `ai:ready` の付け直しは「回答なしの仕切り直し」として残す。3 つの回数を 0 に戻し、未解決の停止を `restarted` で閉じる。作業ブランチはリモートの内容から始め、`work/` の書きかけは捨てる（[orchestrator.md](orchestrator.md)「停止の前の push」）。
- `ai:blocked` の issue は、これまでどおり `ai:ready` の対象外。仕切り直すには先に `abort` する。

## 停止の記録
次の順に行う。

1. `stops/<stopId>.json` を書く
2. `state.json` の `status` を `waiting_human`、`currentStopId` をこの停止、`pendingLabel` を停止に対応するラベルにする。state がまだ無ければ省く
3. 状態ラベルを更新する（「状態ラベルの更新」）
4. `blocked` なら回答案を作る列に積む。回答案は `tick` の外で作って `stops/<stopId>.draft.json` を書き、その前に停止が解決していれば作らない、書かない（[orchestrator.md](orchestrator.md)「回答案の作成」）。失敗したらイベントに記録し、停止はそのまま残す

- 有効な停止は、run で最後の 1 件だけ。新しい停止を書いたら、それより前の未解決の停止を `superseded` で閉じる。
- 着手処理中の停止と、`state.json` を読めないための停止（どちらも `abort` のみ）は、同じ `message` の未解決の停止があれば新しく作らない。ラベルの更新に失敗し続けても停止が増えないようにするため。
- 新しい停止を作ったときは、停止の種類とファイルの場所だけを issue に 1 件コメントする。失敗してもやり直さない。
- 停止を書き込めなかったときは回答を受け取れないので、`status` を `done` にし、ラベルだけを更新して `ai:ready` の付け直しを待つ。ラベルは、停止の種類によらず `ai:needs-human` にする（`ai:blocked` だと、回答待ちとみなされて `ai:ready` が効かない）。

### 停止の記録が壊れているとき
最後の停止を読めず `closed.json` も無ければ、壊れたファイルを残したまま `needs_human` の停止を作り直し、壊れたほうを `superseded` で閉じる。壊れた停止に届いていた回答は `rejected` になる。`state.json` があれば `resume` / `abort`、無いか読めなければ `abort` だけを使える。元が `blocked` でも質問は引き継がない。

## 状態ラベルの更新
停止・再開・終了のどれでも、次のルールで更新する。

- `status` を変える書き込みで `pendingLabel` も一緒に保存し、issue に反映できたら消す。残っていれば、`done` の run も含めて次の tick（再起動後も含む）でやり直す。state が無い run ではメモリ上に持つ。
- やり直すときは、先に issue を取得する。`ai:ready` が付いていれば、最後に付いた時刻（issue のイベントの `created_at`）を `since` と比べる。
  - `since` より後: 人の仕切り直しとみなし、他の状態ラベルだけを外して `pendingLabel` を消し、`dispatchReady` に任せる。ただし、反映するラベルが `ai:blocked` / `ai:running` なら、`ai:ready` も外してそのまま更新する
  - `since` 以前: 実行中や着手前に付いたものなので、`ai:ready` も外してそのまま更新する
  - 時刻を取得できない: 何も変えず、次の tick でやり直す
- `since` はオーケストレーター、`ai:ready` の時刻は GitHub の時計による。応答の `Date` ヘッダーと 5 秒以上ずれていれば、その差で補正してから比べる。GitHub の時刻は秒単位に切り捨てられ、数秒の誤差は残る。停止とほぼ同時に付けた `ai:ready` は外れることがある（そのときは付け直す）。
- `pendingLabel` が残っている issue は `dispatchReady` の対象にしない。判定の前に、残っていた `ai:ready` で再開しないため。
- 初回の更新では `ai:ready` を確認せずに外す。確認すると、実行中に付いた `ai:ready` で、終了した直後に再開してしまうため。
- sandbox の起動は、ラベルの更新の成功を待たない。

## 回答の取り込み

### 検証
- 適用するのは、`receipts/` に結果が無い回答だけ。
- `stopId` を読み取れない回答と、`stopId` に当たる停止が無い回答は、その run の未解決の停止への回答とみなして順序を決める（回答自体は不正として `rejected` にする）。壊れた `abort` の後で、古い `resume` を適用しないため。
- 同じ停止に複数あれば、連番が最大の 1 件（最新）だけを検証・適用し、古いものは「置き換え済み」として `rejected` にする。最新かどうかは、`receipts/` に結果がある回答も含めて決める。最新の回答が不正でも、古い回答には戻らない（人が取り消したつもりの回答を適用しないため）。
- 例外として、古い回答の反映コミット（下記の `Reply-Key`）が既にリモートにあれば、最新の回答に応じて次のように扱う。仕様への二重の追記を防ぐため。リモートを確認できるまでは、どちらも未処理のまま残す（最新が有効な `abort` なら結果は変わらないので、確認せずに適用する）。
  - 有効な `resume`: 古い回答を適用し、確定してから最新のほうを `rejected` にする。先に却下すると、反映に失敗したときに再開できなくなるため
  - 有効な `abort`: `abort` を適用し、古い回答は「置き換え済み」として `rejected` にする。反映コミットはブランチに残す
  - 不正: 最新だけを `rejected` にする。古い回答は適用も却下もせず、次の有効な回答が来るまで未処理のまま残す。`rejected` の理由には、古い回答が仕様に反映済みであることと、次に `resume` を書けばその回答で再開し、やめるなら `abort` を書くことを入れる
- 次のものは `rejected` とし、理由を `receipts/` に書く。イベントへの記録もこのとき 1 回だけ行う。人は新しい連番で書き直す。
  - 形式が不正
  - 最後の停止ではない、または解決済みの停止への回答（解決済みなら `closed.json` の `reason` も理由に書く）
  - `allowedActions` に無い `action`
  - `blocked` の再開で、回答の不足・空の回答・未知または重複した `blockerId` がある
- `resume` は同時実行数に空きがある tick で適用する。空きが無ければ未処理のまま残す。`abort` は待たない。
- `resume` を適用する前に issue が open か確認する。閉じていれば適用せず、「閉じた issue」のとおり停止を閉じる。確認できなければ未処理のまま残す。

### 適用の順序
1. `resume` なら、作業ブランチと仕様を準備する
   1. `blocked` の再開なら、前回の途中で残ったものを `work/` から捨てる。対象は、この停止の `Reply-Key` を持つ未 push のコミットと、仕様ファイルの未コミットの変更だけ
   2. `syncBranch` で、人が push した変更を取り込む（停止の種類によらず行う）
   3. `blocked` の再開なら、`Reply-Key: <停止の uid>/<replyId>` の trailer を持つコミットがブランチにあるか調べる。無ければ仕様に追記してコミットし、push する。trailer は `Approved-by:`（`repliedBy`）、`AI-Proposed: true`、`Reply-Key:`
2. `state.json` を 1 回の書き込みで更新する。`resolutions`、`instructions`、回数、`status`（`running` または `done`）、`lastClosed`、`pendingLabel`（`ai:running`、`abort` なら「すべて外す」）を含める。**ここを確定点とする**
3. `receipts/<replyId>.json`（`accepted`）と `stops/<stopId>.closed.json` を書く
4. 状態ラベルを更新し、`resume` なら sandbox を起動する

- `ai:ready` の仕切り直しも、2 と 3 を同じ順で行う（`replyId` と `receipts/` は無し）。
- 1 に失敗したら `retryBackoffMs` を基準に `maxRetries` 回までやり直す。間隔は失敗のたびに倍にする。この試行回数は run の再試行回数とは別に、回答ごとに数える。メモリ上に持つので、再起動すると 0 に戻る。issue を取得できなかったときは数えない。
- 上限に達したら、`Reply-Key` のコミットがリモートに無いことを確かめ、未 push の反映コミットを捨てて回答を `rejected` にする。人の push と `work/` のコミットが分岐して取り込めないときは、その旨を理由に書く。停止は未解決のままなので、人が書き直せる。リモートにあるか、リモートを確認できなければ却下せず、やり直しを続ける。
- `instructions` は、自動再試行や再起動の後も含め、state に残っている間は起動のたびに sandbox へ渡す（`request.instructions`、[contract.md](contract.md)）。

### state が無い停止への `abort`
確定点になる state が無いので、状態ラベルをすべて外す → `receipts/<replyId>.json`（`accepted`）→ `stops/<stopId>.closed.json` の順に行う。ラベルを外せなければ回答は未処理のまま残るので、次の tick で最初からやり直す。`receipts/` の後で落ちた分は `recover()` が補う。

### 閉じた issue
閉じた issue では sandbox を起動しない。

- 未解決の停止がある run では、`resume` の適用前と、再起動後の最初の tick で issue の状態を確認する。閉じていれば、`status: done`、`lastClosed`（`issue_closed`）、`pendingLabel`（すべて外す）を保存し、`closed.json` を書いてからラベルを外す。届いていた回答は、解決済みの停止への回答として `rejected` になる。state が無ければ、ラベルを外してから `closed.json` を書く。
- 実行中に閉じられたら、sandbox を止める（[stop-run.md](stop-run.md)）。自動再試行の前にも確認する。どちらも停止は作らず、`status: done` にしてラベルを外す。
- issue を開き直して続けるときは `ai:ready` を付ける。ただし、閉じている間に上の確認が行われていなければ、停止は未解決のままで `ai:blocked` も残っている（`factory inbox` に出る）。この場合 `ai:ready` は効かないので、停止に `resume` で回答して続けるか、`abort` してから `ai:ready` を付ける。

## 再起動時の復旧
`recover()` は、`state.json` が無いものも含めて run ディレクトリごとに次の順で調べる。

1. `lastClosed` の停止に `closed.json` や `receipts/`（`replyId` があるとき）が無ければ補う。`accepted` の `receipts/` があるのに `closed.json` が無い停止も、回答の `action` に合わせて補う
2. 最後の停止より前に未解決の停止があれば、`superseded` で閉じる
3. 最後の停止が未解決なら人の回答待ちとする。state が `running` / `retry_wait` でも sandbox は再開しない。state がこの停止を記録していなければ（`currentStopId` が違う、または state が無い）、「停止の記録」の 2 から続ける。このときのラベルの更新は「やり直し」として扱い、`since` は停止の `createdAt` とする。`blocked` で回答案が無ければ作り直す（往復の上限に達したものは除く）
4. 未解決の停止が無ければ、これまでどおり `running` / `retry_wait` の run を再開する。ただし `running` の run に読めない `status.json` が残っていれば、退避する前に確かめ、sandbox を再開せず `needs_human` の停止にする（push しない。[contract.md](contract.md)）
5. `pendingLabel` が残っていれば、`status` によらずラベルの更新をやり直す

確定点の前に落ちた回答は未処理のまま残るので、次の tick で最初から適用する。反映済みなら `Reply-Key` で分かるため、仕様に二重に追記しない。

### 再試行を待つ間に、人がラベルを変えた場合
再開する前に issue を取得し、`ai:needs-human` が付いているか `ai:running` が無ければ、`pendingLabel` で区別する。実行中に変えた場合は [stop-run.md](stop-run.md)。

- 残っている: 確定点の後のラベルの更新漏れとみなし、再開する
- 残っていない: 人が止めるために変えたとみなす。再開せず、`kind=needs_human` の停止を作る。人は `resume` / `abort` で回答できる

## issue に残すもの
- 着手の指示（`ai:ready`）と状態ラベル
- 完了時の PR リンク
- 対応が必要になったときの短い通知（停止の種類とファイルの場所）。質問や回答案の本文は載せない

## 承認の扱い
`runs/` に書ける人は誰でも承認できる。`ai:approved` の付与者で確認する `approvers` は廃止し、設定に残っていれば起動時にエラーにする。アクセス制限はマシンとディレクトリの権限で行う。
複数人での運用や別のマシンからの回答が必要になったら、この前提から見直す。

## Claude に取り次がせる
`/snpa-watch <runsRoot>`（`.claude/skills/snpa-watch/`）を使うと、手元の Claude Code が `runs/` を見張り、停止や完了を知らせる。人が会話で返事をすると、Claude が `snpa reply` で渡す。

`snpa start --all` の run は、`/snpa-watch --all [--projects-dir <dir>]` でまとめて見張る。`snpa watch --all` と `snpa reply --all` を使い、run は `<プロジェクト>/issue-<N>` と書く。`reply --all` は表示だけで、回答は「答えるには」に出るプロジェクトの `runsRoot` に書く（[D236](decisions/D236-watch-reply-all.md)）。

npm の `@snpa/cli` を使うなら、`snpa skill install` でスキルを書き出す（[packages/cli/README.md](../packages/cli/README.md)）。このリポジトリの中では、書き出しも `snpa` のインストールも要らない。

質問には、質問ダイアログ（`AskUserQuestion`）で選んで答えられる。

```mermaid
flowchart TD
  S([停止]) --> K{blocked?}
  K -- はい --> M{ダイアログに収まる?}
  K -- いいえ --> A[使える回答と「あとで決める」を出す]
  M -- はい --> Q[質問ごとに候補を出す]
  M -- いいえ --> T[文章で全件を示し、文章で返事]
  Q -- 選ぶ / Other で書く --> C[渡す全文を見せて確認]
  Q -- あとで決める --> W([何も渡さない])
  A -- 選ぶ / Other で指示を書く --> C
  A -- あとで決める --> W
  T -- 文を補った・直した --> C
  T -- 返事がそのまま全文 --> R([snpa reply])
  C -- 渡す --> R
  C -- Other で書き換える --> C
  C -- あとで決める --> W
```

- 回答案がまだ無い停止は、回答案の通知を待ってから伝える。「回答案は作れなかった」（停止の後で失敗した場合は「回答案を作れなかった」）と「回答案なし」（往復の上限）のときは待たず、回答案なしで質問を伝える。作成の失敗は `orchestrator-events.jsonl` の `draft_failed`、往復の上限は `proposal_round_limit` で見分ける。作成中に `snpa start` が落ちたことは知らせない
- 候補は回答案と snpa の選択肢。3 個以下なら「あとで決める」を足し、4 個なら「Other」に「あとで」と書いて後回しにする
- 次のどれかなら、その停止は全体を文章にする: 質問が 5 件以上、候補が 0 個か 5 個以上の質問がある、長くてダイアログでは条件や影響が落ちる。`AskUserQuestion` が使えない環境でも文章で聞く
- 例: 選択肢「最大 50 件」を選ぶと「最大 50 件にする。」を見せて確認する。「Other」に「80 件に変えて」と書くと、直した全文でもう一度確認する
- 質問と確認の文には、どちらも run（`issue-12` など）を書く。質問の ID は run の中でしか一意でなく、ダイアログの前に出した文は見えないことがあるので、別の run と取り違えないようにするため。確認の文には、`resume` / `abort`、全文、指示も書く
- ダイアログを閉じた、時間切れ、空の答えのときは、何も渡さない
- Claude には、`runs/` の下の `work/` を読ませない。コンテナの中の AI が書ける場所で、置かれた `CLAUDE.md` を、ホストの Claude Code が指示として読み込みうるため。コードの確認は人がする。本物の Claude Code が読み込むかは未確認
- ダイアログで選び、`snpa reply` で渡すところまでは、偽の記録で確かめた（2026-12-29）。確認での書き換え、「あとで決める」、ダイアログを閉じたとき、Remote Control からの選択や「Other」の入力は未確認

- 回答の経路と承認の扱いは変わらない。回答を決めるのは人で、Claude は人の返事が無いまま `resume` も `abort` もしない。ただし、これはスキルの指示による決まりで、snpa は誰が決めた回答かを確かめられない
- 見張りの通知（`snpa watch` の出力）には、AI の書いた文を載せない。質問は `snpa reply` で読む
- スマートフォンからは、Claude Code の Remote Control で手元のセッションを操作して返事をする想定
- 見張りの動作は、偽の記録で確かめた。本物の `snpa start` との組み合わせと、Remote Control からの返事は未確認

## 移行
以前の版（コメント + `ai:approved`）で承認待ちの run には `stops/` が無く、`awaiting_approval` は新しいスキーマに合わない。そのまま切り替えると、回答も中止もできず、`resolutions` も失われる。自動変換はせず、次のようにする。

1. 切り替える前に、以前の版で次の 2 つを無くす
   - `status` が `awaiting_approval` の run: 承認して進めるか、`ai:blocked` を外して `ai:ready` を付ける
     - issue が閉じている場合、以前の版は open の issue しか拾わないため、このままでは無くせない。続けるなら issue を開き直してから上のとおり処理する。続けないなら、オーケストレーターを止めて `runs/issue-<N>/` を `runs/` の外に移し、issue の状態ラベルを外す
   - `pendingEscalation` が残っている run: 以前の版を動かし、issue に伝え終わるまで待つ
2. 新しい版は、どちらかが残る `state.json` を見つけたら、対象の run をすべて示して起動時にエラーにする（閉じた issue の run も含む）。「state なし」として扱わない
3. 以前の版で既に止まっている `done` の run には停止の記録が無いので、続けるときは `ai:ready` を付け直す
