# finalize（push と Draft PR の作成）

実装のループが終わった後、コミットを push し、承認されていれば Draft PR を作る部分の設計（#18）。
ループは [impl-loop.md](impl-loop.md)、契約は [contract.md](contract.md)。

> **状態: 実装済み（#18）。GitHub と本物の Claude で確認済み**（下記「GitHub での確認」）。決定は [decisions.md](decisions.md) の D28、D29。

## 要点
1. **止まり方によらず push する**。PR を作るのは、レビューで承認されたときだけ
2. **push と PR 作成は、コンテナを消した後にホスト側で行う**。GitHub の認証情報はコンテナに渡さない（D11）
3. **AI には CI の定義を変えさせない**。指示書と同じく、変更は元に戻す
4. **push や PR の作成に失敗しても、承認済みの実装をやり直さない**

## 流れ

```mermaid
flowchart TD
  L["実装のループ"] --> D["コンテナを消す<br/>書きかけは stash へ"] --> N{"未 push の<br/>コミットがある？"}
  N -- はい --> P["push<br/>（force は使わない）"]
  N -- いいえ --> K{終わり方}
  P -- 成功 --> K
  P -- "失敗・承認済み" --> E([失敗で終わる<br/>次は push から])
  P -- "失敗・それ以外" --> W["警告を残し、<br/>元の終わり方のまま"]
  K -- 承認 --> R{"開いている PR は？"}
  R -- ある --> U[使い回す] --> S([succeeded 0])
  R -- 無い --> C[Draft PR を作る] --> S
  K -- 不明点 --> B([blocked 40])
  K -- 上限 --> X([loop_exceeded 20])
  K -- 失敗 --> F([failed 10 / 30])
```

| 終わり方 | push | PR |
|---|---|---|
| 承認 | する | Draft で作る。開いている PR があれば使い回す |
| `blocked` / `loop_exceeded` / `failed` | する。失敗しても終わり方は変えず、警告を残す | 作らない |
| 中断（SIGTERM） | しない。猶予が 8 秒しか無い。コミットは `work/` に残り、再開した run が push する | 作らない |

push しないと、`ai:ready` の付け直しで途中のコミットが捨てられ、人が push していると再開時に分岐して止まる。

## CI の定義を守る

```mermaid
flowchart LR
  A["AI が .github/workflows を変更"] -- "そのまま push すると" --> G["GitHub Actions が<br/>変更後の定義で動く"] --> S["リポジトリの secrets を<br/>送り出せる"]
```

PR をレビューする前に、push しただけで動く。レビューでは防げないので、コミットの前に止める。

- `.github/workflows/` と `.github/actions/` への変更（追加と削除も）は、コミットの前に元に戻し、警告を残す
- プロンプトでも変更できないことを伝え、指示書のために必要なら `blockers` に挙げさせる。人が作業ブランチに直接コミットすれば、再開時に取り込まれる

| 案 | 判断 |
|---|---|
| **元に戻す** | **採用**。設定が要らず、普通の issue では止まらない。CI を変える issue だけ、人の作業が要る |
| 変更があれば push せずに止める | AI が余計な変更をしただけで、毎回人を待たせる |
| 設定で許可できるようにする | 一度許すと、関係の無い issue でも変えられる |

**防げないこと**: 今ある CI が `pnpm test` などを実行するなら、AI の書いたコードが CI の中で動く。その手順に secrets を渡していると読まれうる。`ai/` のブランチで動く CI に secrets を渡さないよう、リポジトリ側で設定する。

## push
- `git push origin HEAD:refs/heads/<作業ブランチ>`。hooks は動かさない。1 回 2 分で打ち切る
- 認証は、オーケストレーターの git と同じくホストの git の設定を使う。作業ツリーを読まない操作なので、ホストの設定を読んでも、仕込まれた `filter` などは動かない
- 通信の失敗は、間を空けて 3 回まで試す
- 人が先に push していて拒否されたら `PUSH_REJECTED`。自動では統合しない

## PR
- リポジトリは、契約の `RunRequest` に足す `github`（`owner` / `repo` / `apiBase`）で受け取る。オーケストレーターが自分の設定から渡すので、設定項目は増えない。clone の URL からは推測しない（SSH の別名やローカルのパスもあるため）。人用の `run --spec` だけは、github.com の URL から読む（[human-cli.md](human-cli.md)）
- トークンは、オーケストレーターから引き継ぐ環境変数 `GITHUB_TOKEN` を使う。必要な権限は [orchestrator.md](orchestrator.md)「GitHub のトークン」
- `github` かトークンが無ければ、Claude を動かす前に止める
- 題名は `<issue の題名> (#N)`。本文は `Closes #N`、レビューの要約、`should` の指摘、コミットの一覧。issue 番号が無ければ（人用の `run --spec`）、`(#N)` と `Closes #N` を書かない
- AI が書いた文はコードブロックに入れる。`@名前` での通知や、`Closes #5` で別の issue を閉じることを防ぐ
- 使い回す PR の題名と本文は変えない。人が直しているかもしれないため
- リポジトリが Draft に対応していなければ、警告を残して普通の PR を作る

## 失敗した後の再開
承認されたら、そのときの HEAD とレビューの結果を `out/approved.json` に書く。自動の再試行（`loopStart` が 1 以上）で HEAD が同じなら、コンテナも Claude も動かさず、push から続ける。人の仕切り直し（`loopStart` = 0）では使わない。ループを始めるときに消すので、仕切り直しの途中で止まっても、古い承認は使われない。

PR を作った直後に落ちても、次の起動で開いている PR を見つけて使い回すので、二重に作らない。

## 具体例

| 場面 | 起きること |
|---|---|
| 1. 承認 | push → Draft PR → `succeeded`。issue は `ai:review` になり、PR の URL がコメントされる |
| 2. 実装中に `blocked` | 途中のコミットを push。人は GitHub で差分を見て回答できる |
| 3. ループの上限 | push して `loop_exceeded`。人が続きを直して push すれば、再開時に取り込まれる |
| 4. 承認後、GitHub が落ちていた | 再試行できる失敗。次の起動は push からで、Claude は動かない |
| 5. 実行中に人が push していた | `PUSH_REJECTED`。人が統合してから再開する |
| 6. AI が CI の定義を書き換えた | 元に戻してコミットし、警告を残す |
| 7. PR のレビュー後に、`ai:ready` を付け直した | 同じ PR に新しいコミットが積まれる |

## 契約の変更

| 項目 | 変更 |
|---|---|
| `RunRequest.github` | 追加（任意）。CLI は無ければ始める前に止める |
| `status.pushedSha` / `pr`、`pushed` / `pr_created` | 今の定義のまま使う |

任意の項目の追加なので、`schemaVersion` は 1 のまま。

## エラー

| エラー | 再試行 | 意味 |
|---|---|---|
| `GITHUB_NOT_CONFIGURED` | しない | `github` かトークンが無い |
| `PUSH_FAILED` | する | 通信などで push できない |
| `PUSH_REJECTED` | しない | リモートと分岐している、または権限が無い |
| `PR_FAILED` | 5xx・429・回数の制限の 403・通信の失敗・「PR は既にある」だけする | PR を作れない |
| `NO_CHANGES` | しない | 承認されたが、base との差分が無い |

## 実装の分け方

| PR | 内容 | 確認 |
|---|---|---|
| 1 | CI の定義の保護、止まり方によらない push | 実際の git（ローカルの bare リポジトリ）で具体例 2、3、5、6 |
| 2 | 契約の `github`、PR の作成と使い回し、承認後の再開 | 偽の GitHub API で具体例 1、4、7 |

## GitHub での確認
2026-12-27 に、github.com の試験用リポジトリ（非公開）で、オーケストレーターから本物の Claude（`claude-sonnet-5-6`）で通した。題材は、小さな関数を 1 つ追加する指示書。

- `ai:ready` → 実装 → push → Draft PR → `ai:review` と進み、PR の URL が issue にコメントされた。PR は `Closes #N` で issue に結び付いた
- 同じ issue に `ai:ready` を付け直すと、最初から実行し、同じ PR を使い回した（具体例 7。ただし変更は不要と判断され、新しいコミットは無かった）
- 無効なトークンでは GitHub が 401 を返し、再試行しない `PR_FAILED` になった（PR の一覧の取得だけで確認）
- `runs/` とログに、本物のトークンは残らなかった
- 1 回あたり約 65 秒、API 料金に換算して約 $0.10

**GitHub では未確認**: push の失敗（拒否、権限不足、通信の失敗）、Pull requests の書き込み権限が無いトークン（Contents が無い場合は確認済み）、Draft に対応しないリポジトリ、GHES。
