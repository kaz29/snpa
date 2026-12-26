# 人とのやり取り（stops / replies）— ドラフト

> **状態: ドラフト（未実装）**。方針は決定済み（[decisions.md](decisions.md) D4・D8・D9）。現在のコードは issue コメントと `ai:approved` ラベルで動いている（[orchestrator.md](orchestrator.md)「ブロッカー解消フロー」）。項目名は実装時に zod スキーマで確定する。

## 目的
run が止まったときの質問・回答案・回答を、issue ではなくファイルでやり取りする。issue は依頼と結果だけを読める状態に保つ。
将来の `factory inbox`（停止中の run の一覧）と `factory assist`（回答の作成支援）は、このファイルを読み書きする。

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
- 読み手は `<連番>.json` / `<連番>.draft.json` / `<連番>.closed.json` 以外の名前を無視する。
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
- `spec:` 行の不足など着手前の停止でも作る。このとき `state.json` はまだ無いことがある。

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
| `reason` | `resumed`（回答で再開）/ `aborted`（回答で中止）/ `restarted`（`ai:ready` で仕切り直し）/ `superseded`（新しい停止に置き換わった） |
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
  O->>F: state.json（waiting_human）
  O->>G: 状態ラベルを更新
  O->>F: stops/001.draft.json（AI の回答案）
  H->>F: stops を読み、replies/001.json を書く
  O->>F: tick で replies を読み、検証
  alt 不正な回答
    O->>F: receipts/001.json（rejected と理由）
    H->>F: 理由を読み、replies/002.json を書く
  else 有効な回答
    O->>G: 仕様への追記を commit（Approved-by, Reply-Key）・push
    O->>F: state.json（確定点）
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

- `resume` すると `ai:running` になる。
- `abort` は sandbox を起動せずに run を終える。state があれば `done` にし、状態ラベル（`ai:*`）をすべて外す。issue は open のままにし、ブランチと `runs/` は残す。後から `ai:ready` を付ければ仕切り直せる。
- `ai:ready` の付け直しは「回答なしの仕切り直し」として残す。3 つの回数を 0 に戻し、未解決の停止を `restarted` で閉じる。
- `ai:blocked` の issue は、これまでどおり `ai:ready` の対象外。仕切り直すには先に `abort` する。

## 停止の記録
次の順に行う。

1. `stops/<stopId>.json` を書く
2. `state.json` の `status` を `waiting_human`（現在の `awaiting_approval` を置き換える）、`currentStopId` をこの停止にする。state がまだ無ければ省く
3. 状態ラベルを更新する。失敗したら次の tick でやり直す
4. `blocked` なら回答案を作り、`stops/<stopId>.draft.json` を書く。失敗したらイベントに記録し、停止はそのまま残す

- 有効な停止は、run で最後の 1 件だけ。新しい停止を書いたら、それより前の未解決の停止を `superseded` で閉じる。
- 着手処理中の停止は、同じ `message` の未解決の停止があれば新しく作らない。ラベルの更新に失敗し続けても停止が増えないようにするため。

## 回答の取り込み

### 検証
- 対象は、`receipts/` に結果が無い回答だけ。連番の小さい順に調べ、最初の有効な回答を適用する。
- 次のものは `rejected` とし、理由を `receipts/` に書く。イベントへの記録もこのとき 1 回だけ行う。人は新しい連番で書き直す。
  - 形式が不正
  - 最後の停止ではない、または解決済みの停止への回答
  - `allowedActions` に無い `action`
  - `blocked` の再開で、回答の不足・空の回答・未知または重複した `blockerId` がある
- `resume` は同時実行数に空きがある tick で適用する。空きが無ければ未処理のまま残す。`abort` は待たない。

### 適用の順序
1. `blocked` の再開なら、回答を仕様に反映する
   1. `syncBranch` で作業ブランチを最新にする
   2. `Reply-Key: <停止の uid>/<replyId>` の trailer を持つコミットがブランチにあるか調べる
   3. 無ければ、仕様ファイルの未コミットの変更を捨ててから追記し、コミットする。trailer は `Approved-by:`（`repliedBy`）、`AI-Proposed: true`、`Reply-Key:`
   4. push する
2. `state.json` を 1 回の書き込みで更新する。`resolutions`、回数、`status`（`running` または `done`）、`lastClosed: { stopId, reason, replyId }` を含める。**ここを確定点とする**
3. `receipts/<replyId>.json`（`accepted`）と `stops/<stopId>.closed.json` を書く
4. 状態ラベルを更新し、`resume` なら sandbox を起動する

- state が無い停止への `abort` は 2 を省く。3 の途中で落ちても、同じ `abort` を最初からやり直せばよい（既にあるファイルはそのまま使う）。
- `ai:ready` の仕切り直しも、2 と 3 を同じ順で行う（`replyId` と `receipts/` は無し）。
- 1 に失敗したら `retryBackoffMs` を基準に `maxRetries` 回までやり直す。この試行回数は run の再試行回数とは別に数える。
- 上限に達したら、`Reply-Key` のコミットがリモートに無いことを確かめ、未 push の反映コミットを捨てて回答を `rejected` にする。停止は未解決のままなので、人が書き直せる。リモートにあれば反映済みとして 2 に進む。リモートを確認できなければ却下せず、確認できるまで待つ。
- `instructions` を sandbox に渡すには `RunRequest` の拡張が必要（[roadmap.md](roadmap.md) Q5）。

## 再起動時の復旧
`recover()` は run ごとに次の順で調べる。

1. `lastClosed` の停止に `closed.json` や `receipts/` が無ければ補う（確定点の後で落ちた）
2. 最後の停止より前に未解決の停止があれば、`superseded` で閉じる
3. 最後の停止が未解決なら人の回答待ちとする。state が `running` / `retry_wait` でも sandbox は再開せず、「停止の記録」の 2 から続ける。`blocked` で回答案が無ければ作り直す（往復の上限に達したものは除く）
4. 未解決の停止が無ければ、これまでどおり `running` / `retry_wait` の run を再開する。状態ラベルも state に合わせて直す

- 確定点の前に落ちた回答は未処理のまま残るので、次の tick で最初から適用する。反映済みなら `Reply-Key` で分かるため、仕様に二重に追記しない。
- 再開するかどうかは、ラベルではなく停止が解決しているかで決める。現在の `startRetry` は `ai:needs-human` が付いた issue を再開しないため、確定点とラベル更新の間で落ちた run が止まったままになる。実装時に変える。

## issue に残すもの
- 着手の指示（`ai:ready`）と状態ラベル
- 完了時の PR リンク
- 対応が必要になったときの短い通知（任意）。質問や回答案の本文は載せない

## 承認の扱い
`runs/` に書ける人は誰でも承認できる。`ai:approved` の付与者で確認する `approvers` は廃止し、設定に残っていれば起動時にエラーにする。アクセス制限はマシンとディレクトリの権限で行う。
複数人での運用や別のマシンからの回答が必要になったら、この前提から見直す。
