# 人とのやり取り（stops / replies）— ドラフト

> **状態: ドラフト（未実装）**。方針は決定済み（[decisions.md](decisions.md) D4・D8）。現在のコードは issue コメントと `ai:approved` ラベルで動いている（[orchestrator.md](orchestrator.md)「ブロッカー解消フロー」）。項目名は実装時に zod スキーマで確定する。

## 目的
run が止まったときの質問・回答案・回答を、issue ではなくファイルでやり取りする。issue は依頼と結果だけを読める状態に保つ。
将来の `factory inbox`（停止中の run の一覧）と `factory assist`（回答の作成支援）は、このファイルを読み書きする。

## 前提
- 回答するのは、`runs/` のあるマシンに入れる人だけとする。GitHub 上（スマホアプリなど）からの回答・承認はできない。
- 回答の経路はファイルに一本化する。コメントと `ai:approved` による承認は廃止する。

## ファイル
方向ごとに書き手を 1 つに固定する。

```
runs/issue-<N>/
  state.json                 # オーケストレーターの内部状態。factory は書かない
  orchestrator-events.jsonl
  work/
  out/                       # sandbox の出力（変更なし）
  stops/                     # agent → factory（書き手: オーケストレーター）
    001.json                 #   停止の内容
    001.draft.json           #   AI の回答案（できた時点で追加）
  replies/                   # factory → agent（書き手: factory）
    001.json                 #   人の回答
```

- 書いたファイルは変更しない。一時ファイルに書き切ってから正式な名前にし、既存のファイルは上書きしない。
- 停止の内容と回答案を分けるのは、回答案の作成を待たずに停止を一覧へ出し、作成に失敗しても人が回答できるようにするため。
- sandbox は `stops/` も `replies/` も読み書きしない。オーケストレーターが検証し、`request.json` に入れて渡す（D3 の境界は変えない）。

### `stops/<stopId>.json`

| 項目 | 説明 |
|---|---|
| `schemaVersion`, `runId`, `stopId`, `createdAt` | `stopId` は run 内の連番 |
| `kind` | `blocked` / `loop_exceeded` / `failed` / `needs_human` |
| `message` | 停止理由 |
| `blockers[]` | `kind=blocked` のときの質問（[contract.md](contract.md) の `Blocker`） |
| `lastReview`, `error` | sandbox の `status.json` にあれば写す |

- 自動再試行で続ける失敗と、成功では作らない。
- `spec:` 行の不足など着手前の停止でも作る。このとき `state.json` はまだ無いことがある。

### `stops/<stopId>.draft.json`

| 項目 | 説明 |
|---|---|
| `schemaVersion`, `stopId`, `createdAt` | |
| `proposals[]` | `{ blockerId, answer, rationale }`。推測を含む提案であり、確定ではない |

`blocked` 以外の停止に対する回答案の形式は未決（#21 で決める）。

### `replies/<連番>.json`

| 項目 | 説明 |
|---|---|
| `schemaVersion`, `runId`, `createdAt` | |
| `stopId` | どの停止への回答か |
| `action` | `resume` / `abort` |
| `answers[]` | `{ blockerId, answer }`。`blocked` の再開では全ブロッカー分が必須 |
| `instructions` | 進め方の指示（任意）。仕様の変更は仕様ドキュメントに書く |
| `repliedBy` | 回答者。自己申告であり、認証ではない |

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
  O->>G: 状態ラベルを更新
  O->>F: stops/001.draft.json（AI の回答案）
  H->>F: stops を読み、replies/001.json を書く
  O->>F: tick で replies を読み、検証
  O->>G: 仕様への追記を commit（Approved-by）・push
  O->>S: resume（request.json に回答を入れる）
```

## 取り込みの規則
- 対象は、その run で最後の、まだ回答を取り込んでいない停止だけ。古い `stopId` への回答は適用しない。
- 同じ停止に有効な回答が複数あれば、連番が最小のものだけを使う。
- 形式が不正、または回答が足りないものは適用せず、理由をオーケストレーターのイベントに記録する。人は新しい連番で書き直す。
- 取り込んだ回答も記録し、再起動後に二重に適用しない。
- `blocked` の回答は、これまでどおり仕様に追記してコミットし、`resolutions` にも入れる。`Approved-by:` には `repliedBy` を使う。
- `instructions` を sandbox に渡すには `RunRequest` の拡張が必要（[roadmap.md](roadmap.md) Q5）。
- `ai:ready` の付け直しは「回答なしの仕切り直し」として残す。未回答の停止は閉じる。`ai:blocked` の issue は、これまでどおり対象外。

## issue に残すもの
- 着手の指示（`ai:ready`）と状態ラベル
- 完了時の PR リンク
- 対応が必要になったときの短い通知（任意）。質問や回答案の本文は載せない

## 承認の扱い
`runs/` に書ける人は誰でも承認できる。`ai:approved` の付与者で確認する `approvers` は使えなくなる。アクセス制限はマシンとディレクトリの権限で行う。
複数人での運用や別のマシンからの回答が必要になったら、この前提から見直す。
