blocked by #242
blocked by #243

## 背景
run が完了して `ai:review` になった後、別の仕組みにレビューを頼むには、人が気づいて依頼するか、GitHub を外から見張る必要がある。

完了したときに利用者のコマンドを呼ぶ hook を用意し、レビューの依頼などを自動でつなげられるようにする。

## 動作
設定に hook があれば、`snpa start` が run の完了を `ai:review` に反映した後、コマンドをホストで実行し、stdin に JSON を渡す。設定が無ければ、今までと変わらない。

```json
"hooks": {
  "review": { "command": ["/path/to/request-review.sh"], "timeoutMs": 60000 }
}
```

- `timeoutMs` は省略でき、既定は 60000
- `hooks` に知らない名前があれば、起動時にエラーにする。書き間違いに気づけるように
- シェルを通さずに起動する。`command` の相対パスは、`proposer.command` と同じく、起動した場所から見る

### 渡す JSON
```json
{
  "schemaVersion": 1,
  "event": "review",
  "deliveryId": "0b0e6c1e-6f0b-4c39-9d55-0a4b8f6f7a11",
  "runId": "issue-12",
  "repo": { "owner": "your-org", "name": "your-repo", "apiBase": "https://api.github.com" },
  "issue": { "number": 12 },
  "branch": "ai/issue-12",
  "baseBranch": "main",
  "pr": { "number": 34, "url": "https://github.com/your-org/your-repo/pull/34" }
}
```

- `pr` は、PR の URL を取得できなかったとき `null`
- 題名、本文、AI の要約は入れない。信用できない文なので、必要なら受け手が GitHub から読む
- `deliveryId` は完了ごとに変わり、やり直しでは変わらない。受け手が重複を見分けるために使う

### 呼ぶとき、呼ばないとき

| 出来事 | hook |
|---|---|
| run が完了し、`ai:review` を付けられた | 呼ぶ |
| ラベルの更新に失敗した | まだ呼ばない。やり直して付けられた後に呼ぶ |
| `ai:ready` を付け直し、もう一度完了した | 新しい `deliveryId` で呼ぶ |
| 呼び終わる前に `ai:ready` を付け直した | 前の完了の分は、まだ呼んでいなければ取りやめる |
| 人が `ai:review` を手で付けた | 呼ばない |
| 質問や失敗で止まった | 呼ばない |
| hook を設定する前に完了していた | 呼ばない |

### 失敗したとき
```mermaid
flowchart LR
  D([ai:review に反映]) --> R[コマンドを実行]
  R -- 終了コード 0 --> E([終わり])
  R -- 0 以外、時間切れ、起動できない --> C{maxRetries 回<br/>やり直した?}
  C -- いいえ --> W[retryBackoffMs から<br/>倍々に待つ] --> R
  C -- はい --> L([エラーのログを出して終わり])
```

- 未完了の呼び出しは `state.json` に残し、再起動の後も続ける。回数も引き継ぐ
- コマンドの成功を記録する前に落ちると、2 回呼ぶことがある。漏れるよりよいので許容し、文書に書く
- 失敗しても、run の結果、`ai:review`、完了のコメントは変えない
- やり直しを待つ間に設定から hook を消したら、呼ばずに取りやめ、ログに残す

## 守ること
- hook の実行中も、ほかの run の処理を止めない。`tick` は run を順に処理するので、`tick` の中で終わるのを待たない
- 時間切れと `snpa start` の終了のときは、コマンドが起動した子プロセスもまとめて止める。終了で止めた分は、次の起動でやり直す
- snpa が使う GitHub と Claude の認証（`GITHUB_TOKEN`、`GH_TOKEN`、`GITHUB_ENTERPRISE_TOKEN`、`GH_ENTERPRISE_TOKEN`、`CLAUDE_CODE_OAUTH_TOKEN`、`ANTHROPIC_API_KEY`）は、hook の環境変数から除く。ほかの環境変数は渡すので、hook 用の認証は別の名前で渡せる
- コマンドの出力は snpa のログに載せない。認証情報が混ざることがあるため。ログには runId、`deliveryId`、終了コードか時間切れだけを出す
- hook は設定ファイルにだけ書ける。対象リポジトリや issue からは指定できない
- 実行時の依存は増やさない

## 起動前の点検（`--check`）
コマンドが見つかり、実行できるかを確かめ、だめなら NG にする。本当に依頼が飛ぶので、コマンドは実行しない。実行していないことを表示に書く。

## 受け入れ条件
テストでは、stdin と環境変数を記録する偽のコマンドを使う。

- [ ] run が完了すると、`ai:review` が付いた後に 1 回だけ呼ばれ、上の JSON が渡る
- [ ] ラベルの更新に失敗した間は呼ばれず、付けられた後に呼ばれる
- [ ] 失敗すると、同じ `deliveryId` で `maxRetries` 回までやり直す。使い切ったらエラーのログを出し、それ以上呼ばない
- [ ] やり直しを待つ間に再起動しても、続きから呼ばれ、回数も引き継がれる
- [ ] コマンドが終わらなくても、ほかの run は進む。時間切れと `snpa start` の終了で、子プロセスも残らない
- [ ] `ai:ready` を付け直して完了すると、新しい `deliveryId` で呼ばれる。前の完了の未実行の分は呼ばれない
- [ ] 質問や失敗で止まった run と、hook の設定が無いときは、呼ばれない
- [ ] 上に挙げた認証情報が、hook の環境変数に入らない
- [ ] `hooks` の知らない名前や、空の `command` は、起動時にエラーになる
- [ ] `--check` は、コマンドを実行せずに、見つからないことと実行できないことを NG にする
- [ ] `docs/orchestrator.md` と `packages/cli/README.md` に、設定、JSON、2 回呼ばれうることの説明と、レビューを頼むスクリプトの例がある。`docs/decisions.md` に決定と理由がある

## 手がかり
- 完了の処理は `packages/orchestrator/src/orchestrator/orchestrator.ts` の `handleExit`（`succeeded`）と `finishRun`。伝え直しは `pendingLabel` / `pendingComment` と同じ考え方
- 保存する状態は `state.ts` の `RunStateFile`、設定は `config.ts`、点検は `check.ts`
- コマンドに JSON を渡す例は `adapters/command-proposer.ts`。ただし、子プロセスまでは止めない

## 関連
#192（`ai:review` になったら PR の Draft を外す）と両方入ったときは、Draft を外した後に hook を呼ぶ。Draft の PR をレビューしない仕組みがあるため。後から入れるほうが、この順序にする。

## 対象外
- `ai:review` 以外のタイミング（停止、着手など）。必要になったら `hooks` に名前を足す
- HTTP の webhook。必要なら hook のコマンドから `curl` などで送る
- 外部の仕組みから結果を受け取り、run を再開すること
- `snpa run` からの呼び出し


## 確定事項（Issue #193 / 承認: kaz）

### relabel-after-hook-attempt: `ai:ready` を付け直した時点で、前の完了の hook が「1 回以上実行して失敗し、やり直し待ち」または「実行中」だった場合、前の完了の分をどう扱いますか？

`ai:ready` の付け直しに気づいた時点で、前の完了の hook がまだ成功していなければ、次のように扱う。

- 未実行の分と、やり直し待ちの分は取りやめ、以後呼ばない。取りやめたことを runId と `deliveryId` とともにログに残す
- 実行中のコマンドは止めず、終了か時間切れまで動かす。失敗や時間切れで終わっても、やり直さない
- 取りやめたことは `state.json` に反映し、再起動の後も前の完了の分を呼ばない。実行中に `snpa start` が終了して止めた場合も、付け直した後の分は次の起動でやり直さない
- 前の完了のコマンドが実行中のまま次の完了に達したときは、新しい `deliveryId` の呼び出しを別に扱い、前の結果で上書きしない

### hook-env-credential-scope: hook の環境変数から認証情報を除くとき、指示書の 6 つの名前だけを除きますか？ それとも、同じ値を持つ別名の変数や `ANTHROPIC_AUTH_TOKEN` も除きますか？（`auth.*Env` に指定した変数は、ほかの子プロセスと同じく除く前提です）

hook の環境変数からは、次の変数を名前で除く。

- `GITHUB_TOKEN`、`GH_TOKEN`、`GITHUB_ENTERPRISE_TOKEN`、`GH_ENTERPRISE_TOKEN`、`CLAUDE_CODE_OAUTH_TOKEN`、`ANTHROPIC_API_KEY`、`ANTHROPIC_AUTH_TOKEN`
- 設定の `auth.*Env` に指定した変数

値の比較はしない。同じ値でも、上に当たらない名前の変数は hook に渡す。hook 用の認証は別の名前で渡せること、snpa と同じトークンを別の名前で置くと hook に渡ることを、文書に書く。


## 確定事項（Issue #193 / 承認: kaz）

### hook-when-draft-undraft-denied: トークンの権限が足りず、PR の Draft を自動で外せなかったとき(人に手で外すよう案内する場合)、review の hook は呼びますか？

トークンの権限が足りず、PR の Draft を自動で外すのをやめたときも、`ai:review` を付けられていれば review の hook を呼ぶ。

- hook を呼ぶのは、Draft を外せた後か、権限の不足で外すのをやめた後とする。一時的な失敗で Draft の解除をやり直している間は、まだ呼ばない
- Draft のまま呼んだときも、`deliveryId`、やり直し、取りやめの扱いは通常と同じにする。人が後から手で Draft を外しても、もう一度は呼ばない
- 渡す JSON の形は変えない。Draft のまま呼ばれることがあるので、Draft の PR を扱わない受け手は、GitHub から PR の状態を確かめて対処する必要があることを、文書に書く
