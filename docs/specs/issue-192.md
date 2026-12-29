## 背景
snpa が作る PR は、run が完了して `ai:review` になっても Draft のまま残る。レビューを始めるには、人が毎回「Ready for review」を押す必要がある。Draft の間は、CODEOWNERS へのレビュー依頼や、Draft を対象にしないレビューの仕組みも動かない。

AI のレビューで承認され、人のレビュー待ちになったら、snpa が Draft を外す。

## 動作
`snpa start` が、run の完了を `ai:review` に反映した後、その run の PR の Draft を外す。設定は増やさず、いつも行う。

```mermaid
flowchart LR
  S([run が完了]) --> L[ai:review を付ける]
  L -- 付けられた --> D{PR は開いていて<br/>Draft か}
  L -- 失敗 --> L2[次の tick でやり直す] --> L
  D -- はい --> R[Draft を外す] --> E([終わり])
  D -- いいえ --> E
  R -- 一時的な失敗 --> R2[次の tick でやり直す] --> D
  R -- 権限の不足 --> W([エラーのログを出して終わり])
```

| 出来事 | Draft |
|---|---|
| run が完了し、`ai:review` を付けられた | 外す |
| ラベルの更新に失敗した | まだ外さない。やり直して付けられた後に外す |
| 人が先に Draft を外していた、またはリポジトリが Draft に対応していない | 何もしない。エラーにもしない |
| PR が閉じられた、またはマージされた | 何もしない |
| PR の番号を取得できていない（`status.pr` が無い） | 何もしない |
| 質問、ループの上限、失敗、人の操作で止まった | Draft のまま |
| 人が `ai:review` を手で付けた | 何もしない |
| 外し終わる前に `ai:ready` を付け直した | 前の完了の分は取りやめる。次に完了したときに外す |
| 外した後に `ai:ready` を付け直した | Draft には戻さない。同じ PR にコミットが積まれる |
| 外した後に、人が Draft に戻した | そのままにする。もう一度完了したら外す |

### 失敗したとき
- 通信の失敗、5xx、rate limit では、次の tick でやり直す。まだ外していないことは `state.json` に残し、再起動の後も続ける
- PR の状態を読めないときは、外れていると決めつけず、次の tick で確かめ直す
- 権限の不足では、やり直しても直らないので、対象の PR と必要な権限（Pull requests: Read and write）をエラーのログに 1 回出して、やめる。ラベルの権限不足（D45）と違い、`snpa start` は終えない。人が手で外せるため
- 失敗しても、run の結果、`ai:review`、完了のコメントは変えない。ほかの run の処理も止めない

## 守ること
- Draft を外すのはオーケストレーターが行い、GitHub の認証はホストから出さない
- 外す対象は、その run の `status.json` にある PR だけ
- 項目の無い以前の版の `state.json` も、そのまま読める
- 契約（`packages/common/src/schema.ts`）と実行時の依存は変えない

## 受け入れ条件
テストでは、本物の GitHub を呼ばず、偽の GitHub を使う。

- [ ] run が完了すると、`ai:review` が付いた後に、その run の PR の Draft が外れる
- [ ] ラベルの更新に失敗した間は外さず、付けられた後に外す
- [ ] 一時的な失敗では次の tick でやり直し、間に再起動しても続きから外す
- [ ] GraphQL が 200 で `errors` を返したときも、失敗として扱う
- [ ] 権限の不足では、エラーのログを 1 回出してやめ、`snpa start` とほかの run は動き続ける
- [ ] Draft でない PR、閉じた PR、マージ済みの PR、PR の番号が無い run では、変更の要求を送らず、エラーにもならない
- [ ] 質問、上限、失敗、人の操作で止まった run の PR は、Draft のまま
- [ ] 外し終わる前に `ai:ready` を付け直すと、前の完了の分では外さない
- [ ] Draft を外せなくても、`ai:review` と完了のコメントは今までどおり付く
- [ ] `docs/orchestrator.md`（終了時の振り分け、トークンの権限）、`docs/finalize.md`、`packages/cli/README.md` が新しい動作に合い、`docs/decisions.md` に決定と理由がある
- [ ] `packages/cli/package.json` の `version` が、次の版になっている（すでに上げてあれば、そのまま）

## マージの前に人が確かめること
- 試験用のリポジトリで、`docs/orchestrator.md` にある権限の fine-grained PAT を使い、Draft が実際に外れること。偽の GitHub では、必要な権限を確かめられない

## 手がかり
- 完了の処理は `packages/orchestrator/src/orchestrator/orchestrator.ts` の `handleExit`（`succeeded`）と `finishRun`。やり直しは `pendingLabel` / `pendingComment` と同じ考え方で、保存する状態は `state.ts` の `RunStateFile`
- GitHub の操作は `ports.ts` の `Tracker` と `adapters/github.ts`。REST の PR の更新では Draft を外せないので、GraphQL の `markPullRequestReadyForReview` を使う。今の `graphql()` は query 専用
- GraphQL の権限の不足は、HTTP 403 ではなく、200 の `errors`（`type` が `FORBIDDEN` など）で返ることがある
- テストの偽物は `packages/orchestrator/test/fakes.ts`

## 関連
#193（`ai:review` になったときに呼ぶ hook）と両方入ったときは、Draft を外した後に hook を呼ぶ。後から入れるほうが、この順序にする。権限の不足で外すのをやめたときも、hook は呼ぶ。

## 対象外
- `snpa run` で作った PR。`ai:review` が付かず、手元で実行した人が続けて確認するため、Draft のまま
- `ai:ready` を付け直したときに、PR を Draft に戻すこと
- Draft のままにする設定
- レビュアーの指定とレビューの依頼
- 既に完了している run の PR
