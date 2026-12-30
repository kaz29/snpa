## 現象
停止（`blocked`）の回答案を作る AI が、同じ `blockerId` の回答案を 2 件返すと、検証で弾かれ、その停止の回答案が 1 件も保存されない。`snpa start` を起動し直すまで、作り直しもされない。

```
{"level":"error","message":"failed to draft answers","runId":"issue-201","stopId":"001","error":"proposer exited 1: blockerId が重複しています: default-branch-unknown\n"}
```

質問は 3 件で、ID は別々だった。重複したのは AI の出力だけ。`snpa start` の設定や質問の側に誤りは無い。

## 原因
- 指示文（`packages/orchestrator/src/proposer/common.ts` の `INSTRUCTIONS`）は「全件について 1 件ずつ」と求めているが、守られないことがある
- 出力の形（`ProposerOutput`）は配列で、`blockerId` はただの文字列。重複や抜けがあっても、形としては正しい
- `checkProposals` が重複を見つけると例外になり、`draftAnswers` は `draft_failed` を記録して終わる。作り直すのは、起動時の `checkRecoveredStops` だけ

## 動作

### 1. 重複を返せない形にする（本命）
- AI に返させる形を、配列から、質問の ID をキーにしたオブジェクトに変える

  ```json
  {"proposals": {"default-branch-unknown": {"answer": "...", "rationale": "..."}}}
  ```
- スキーマは、入力の `blockers` から毎回作る。全 ID を必須にし、ほかのキーを禁止する。重複、抜け、未知の ID をまとめて防ぐ
- Claude には `--json-schema` で渡す。Copilot CLI にはスキーマを渡す引数が無いので、`OUTPUT_FORMAT` の指示を同じ形に直す
- `INSTRUCTIONS` も新しい形に合わせる
- 出力の検証は残す。抜けと未知の ID は、今と同じく理由を出して失敗にする

### 2. 検証に落ちたら、1 回だけ作り直す（保険）
- AI の出力が JSON でない、形が違う、抜けや未知の ID がある場合に、AI をもう 1 回だけ呼ぶ。それでも駄目なら、今と同じく失敗にする
- CLI を起動できない、認証や利用枠のエラー、時間切れでは、作り直さない
- 2 回を合わせて `--timeout-ms` に収める。外側の `proposer.timeoutMs` に先に止められると、AI の CLI のプロセスが残るため
- 作り直したことと理由を、stderr に出す

### 変えないもの
- `snpa propose` の stdout（`blockerId`、`answer`、`rationale` の配列）と、`stops/<stopId>.draft.json` の形
- 回答の側の検証（`packages/orchestrator/src/orchestrator/replies.ts`）

## 採らない案
- 重複したら先の 1 件を使う: 2 件の内容が違うとき、どちらが正しいか分からないまま人に見せることになる
- 指示文を強めるだけ: 今も「1 件ずつ」と書いてあり、それで起きた

## 完了の条件
- [ ] Claude に渡すスキーマが、質問の全 ID を必須にし、ほかのキーを禁止していることのテストがある
- [ ] 1 回目の出力が不正で 2 回目が正しければ、回答案ができるテストがある（Claude と Copilot）
- [ ] 2 回とも不正なら、理由を出して失敗し、3 回目を呼ばないテストがある
- [ ] 起動の失敗、CLI のエラー、時間切れでは作り直さないテストがある
- [ ] `docs/orchestrator.md` を動作に合わせ、`docs/decisions/` に理由を足す
- [ ] `pnpm typecheck` と、関係するテストが通る

## 未確認
- 質問の ID をキーにしたスキーマを、本物の Claude CLI がどこまで守るか。利用枠を使うので、人の承認を得てから確かめる。テストでは本物を呼ばない
- AI が重複を返しやすい条件
