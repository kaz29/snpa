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


## 確定事項（Issue #202 / 承認: kaz）

### duplicate-json-key: 新しい形で、AI が同じ質問 ID のキーを 2 回書いた場合（例: {"proposals": {"b1": {…}, "b1": {…}}}）、どう扱いますか？ 特にスキーマを指定できない Copilot で、不正として扱う（1 回作り直し、駄目なら失敗にする）必要がありますか？ それとも、後の 1 件が使われるのを許容しますか？

AI の出力で、`proposals` の中に同じ質問 ID のキーが 2 回以上ある場合は、不正な出力として扱う。抜けや未知の ID と同じく 1 回だけ作り直し、それでも駄目なら、重複した ID を理由に出して失敗にする。後の 1 件を黙って使うことはしない。

- 検出は `JSON.parse` の結果ではなく、生の出力に対して行う。依存パッケージは足さない
- キーは、エスケープを解いた後の文字列で比べる。`answer` や `rationale` の文字列の中に現れる、キーに似た文字は数えない
- 生の JSON 文字列を得られる経路に適用する。Copilot では必ず検出する。Claude で、CLI が解析済みのオブジェクトとして返す場合は、スキーマでの防止に任せる
- 重複キーで 1 回作り直すこと、2 回とも重複なら失敗することのテストを、Copilot について足す

### claude-schema-retry-error: Claude CLI が「スキーマに合う出力を作れなかった」というエラー（is_error: true。subtype が error_max_structured_output_retries のようなもの）を返した場合、1 回作り直しますか？ それとも、ほかの CLI エラーと同じく作り直しませんか？

Claude CLI が「スキーマに合う出力を作れなかった」ことを示すエラーを返した場合は、出力の不正とみなし、1 回だけ作り直す。

- 判定は、stdout の結果 JSON の `subtype` が `error_max_structured_output_retries` と一致することで行う。一致すれば、終了コードが 0 でなくても作り直しの対象にする
- それ以外の `is_error: true` と異常終了、`subtype` を読み取れない場合は、CLI のエラーとして作り直さずに失敗にする
- 作り直しは、ほかの不正な出力と合わせて 1 回までとし、`--timeout-ms` の残り時間に収める
- この `subtype` で作り直すことと、ほかの CLI エラーでは作り直さないことのテストを足す
- `subtype` の実際の名前と終了コードは「未確認」に加え、本物の Claude CLI を人の承認を得て確かめるときに、合わせて確認する

### retry-notice-visibility: 作り直して成功した場合、その事実と理由は `snpa start` のログにも出す必要がありますか？ それとも、`snpa propose` の stderr に出すだけでよいですか？

作り直したことと理由は、`snpa propose` の stderr に出すだけでよい。`snpa start` のログには出さず、`CommandProposer` と `Proposer` のポートは変えない。

- 2 回とも不正で失敗した場合は、今と同じく、stderr の内容が `snpa start` の `failed to draft answers` のログに入る
- 作り直して成功した場合は `snpa start` のログに残らない。この制限を `docs/orchestrator.md` に書く
