関連: #165（`status --follow` の表示）、#178（待ち始めたことのログ）、#204（run の一覧）、#174（英訳）

## 背景
`snpa start` は、端末で動かしても 1 行の JSON をそのまま出す。run の開始や停止、人がすることを読み取りにくい。

```
{"ts":"2026-12-30T05:03:22.120Z","level":"warn","message":"不明点があり、進められません。","runId":"issue-12","kind":"blocked","stopId":"001"}
```

また、run が完了しても何も出ない。画面を見ているだけでは、終わったことが分からない。

## 動作
標準出力が端末なら、`snpa status --follow` と同じ「時刻、記号、文」の形で出す。

```
12/30 14:03:10 👂 issue を待っています: your-org/your-repo（ラベル ai:ready）
12/30 14:03:22 🔨 issue-12  開始しました
12/30 14:11:47 🙋 issue-12  質問があるので止まりました: 不明点があり、進められません。
                  回答する: snpa reply /path/to/runs
12/30 14:20:05 🔨 issue-12  再開しました
12/30 14:41:30 🍺 issue-12  完了しました: https://github.com/your-org/your-repo/pull/41
12/30 14:42:00 ❌ issue-15  issue を取得できません。あとでやり直します: fetch failed
```

### 出力の形の決め方

| 条件 | 形 |
|---|---|
| 標準出力が端末 | 見やすい表示 |
| 端末でない（パイプ、ファイル、systemd など） | 今の JSON |
| `--json` を付けた | 端末でも今の JSON |

- `--json` と `--check` の併用は、使い方の誤り（2）
- `NO_COLOR` があれば、端末でも色を付けない
- 起動時のエラーと `--check` の表示は変えない

### 足すログ
run が完了したら、info のログを 1 回出す。JSON の出力にも入る。

```json
{"ts":"...","level":"info","message":"run succeeded","runId":"issue-12","pr":"https://github.com/your-org/your-repo/pull/41"}
```

PR の URL を取得できなかったときは `pr` を `null` にし、端末には「完了しました（PR の URL を取得できていません）」と出す。

### 文と記号
- 記号と色は、ログの種類と項目だけで決める。文の中身では変えない
- 停止、完了、終了の記号は、`snpa status` の一覧（#204、`packages/sandbox/src/status-list.ts`）とそろえる

| 種類 | 記号 | 色 |
|---|---|---|
| 待ち始めた | 👂 | 青 |
| run の開始、再開 | 🔨 | 青 |
| 完了 | 🍺 | 緑 |
| 停止（種類によらない） | 🙋 | 黄 |
| 中止、issue が閉じたことによる終了 | 🚫 | 灰色 |
| ほかの warn（再試行の予約など） | ⚠️ | 黄 |
| error | ❌ | 赤 |
| ほかの info | なし | 灰色 |

- 日付も出す。常駐は日をまたぐため
- run の名前を文の前に出す。`runId` が無く `issue` だけのログは `issue-<番号>` とする。`--all` では `order-api/issue-12` のように、プロジェクト名を付ける
- 今ある英語のログは、それぞれ日本語の文にする。`error` の項目は文の後に付ける。`run failed; retry scheduled` のように一部が変わるものも含む
- もともと日本語のログ（権限の不足、shim の注意）は、文をそのまま出し、`error` があれば後に付ける
- 対応する文が無いログは、捨てずに、元の `message` と残りの項目（`key=value`）を出す
- 停止には、種類（質問、ループの上限、失敗、人の対応が必要）、理由の 1 行目、回答のコマンド（`snpa reply <runsRoot>`）を出す。2 行目以降にはレビューの要約など AI の書いた文が入るので出さない。詳細は `snpa reply` で見る
- 値はすべて `plainText` を通してから色を付ける。2 行目以降は字下げし、別のログに見える行を作らせない

### 同じログの繰り返し
依存待ち（`dependency still open; skipping`）と、「あとでやり直す」エラーは、確認のたびに同じものが出て、ほかの行が流れてしまう。端末の表示では、時刻のほかがすべて同じものは、前に出してから 10 分間は出さない。run の開始や停止など、ほかのログは省かない。JSON は今までどおりすべて出す。

## 守ること
- 今ある JSON のログの `message`、項目、出る順番と回数を変えない（完了の 1 行が増えるだけ）
- orchestrator から sandbox のコードを import しない
- 実行時の依存を増やさない

## 作り方
- `packages/orchestrator/src/log-view.ts`（新規）: ログ 1 件を受け取り、表示する文か、省くなら `null` を返す。時刻は引数で受け取り、単体でテストできるようにする
- 整形には、JSON にする前の `message` と `meta` を別々に渡す。停止のログ（`stopped; waiting for human`、`failed to record stop`）は `meta` にも `message`（停止の理由）があり、JSON では上書きされて、元の `message` が残らない。JSON の形は変えない
- `packages/orchestrator/src/start.ts`: `serve` の `logger` で、JSON と見やすい表示を選ぶ。回答のコマンドに使う `runsRoot` は、プロジェクトの設定から渡す
- `packages/orchestrator/src/orchestrator/orchestrator.ts`: `handleExit` の `succeeded` に、完了のログを足す
- `packages/common/src/terminal.ts` の `isTty`、`useColor`、`plainText`、`indentRest`、`shellQuote` を使う。`packages/sandbox/src/status.ts` の `line` にある「時刻、記号、色」の組み立ては、common に移して両方で使う。`status` の表示は変えない
- `packages/cli/src/main.ts`、`completion.ts`: `--json` を足す

## 採らない案
- 常に見やすい表示にする: ログを JSON で保存、処理している使い方が壊れる
- フェーズの開始と終了も流す: 複数の run の行が混ざって読みにくい。1 件は `snpa status --follow`、全体は `snpa status --follow <runsRoot>` か `snpa status --all --follow` で見る

## 完了の条件
- [ ] ログの種類ごとの文、記号、`--all` の名前、対応する文が無いログのテストがある
- [ ] `packages/orchestrator/src` で出しているログの `message` に、対応する文があることを確かめるテストがある（足し忘れに気づけるように。もともと日本語のログは除く）
- [ ] 値に制御文字や改行があっても、端末を操作できず、別のログのように見えないテストがある
- [ ] 停止の理由の 2 行目以降が、端末の表示に出ないテストがある
- [ ] 繰り返しを省くこと、10 分後にまた出すこと、run の開始は省かないことのテストがある
- [ ] 端末、端末でない、`--json`、`NO_COLOR` で、出力の形と色が表のとおりになるテストがある
- [ ] `--json` と `--check` を併用すると 2 で終わるテストがある
- [ ] run の完了のログが、PR の URL を付けて 1 回だけ出る e2e がある
- [ ] JSON を読む今のテストと、`status` の今のテストが、書き換えずに通る
- [ ] 使い方の表示、シェルの補完、`packages/cli/README.md`、`docs/orchestrator.md` を合わせ、`docs/decisions/` に決定と理由を足す
- [ ] `packages/cli/package.json` の `version` を 0.10.0 に上げる（0.9.0 は公開済み）
- [ ] `pnpm typecheck` と、関係するテストが通る

## 対象外
- run の中のフェーズ、経過時間、スピナーの表示
- ログのファイルへの保存、`--log-level` などの絞り込み
- `snpa watch`、`snpa status` の表示の変更


## 確定事項（Issue #211 / 承認: kaz）

### repeat-suppress-scope: 端末で 10 分間省く「あとでやり直す」エラーは、どこまでを指しますか。`message` が `…; will try again` のものだけですか。それとも、`tick failed` のように文言には無いが次の確認でまた試すエラーも含めますか。

端末の表示で 10 分間省く対象は、次のログとする。

- 依存待ち（`dependency still open; skipping`）
- `message` が `; will try again` で終わるエラー
- `message` に `will try again` が無くても、次の確認で同じ処理をまた試すため、確認のたびに出うるエラー（`tick failed`、`cannot tell whether a previous sandbox is still running; not starting` など）

対象は、ログの `message` ごとに `log-view.ts` で明示する。error のログを一律には省かない。`failed to record stop` など、1 回の出来事を知らせるエラーは対象にしない。

同じログかどうかは、時刻のほかのすべて（level、`message`、`error` を含む全項目、プロジェクト名）が同じかで決める。1 つでも違えば、すぐに出す。

### unrecorded-stop-display: 停止の記録に失敗したとき（`failed to record stop` と、続けて出る `stopId` の無い `stopped; waiting for human`）、端末には何を出しますか。このとき停止のファイルは無いので、`snpa reply <runsRoot>` では回答できません。

停止の記録に失敗したときは、端末に次のように出す。

- `failed to record stop` は error として ❌（赤）で出す。文は「停止を記録できませんでした」とし、停止の理由の 1 行目と `error` を付ける。回答のコマンドは出さない。
- `stopId` の無い `stopped; waiting for human` は、停止として 🙋（黄）で出し、種類と理由の 1 行目を付ける。回答のコマンド（`snpa reply <runsRoot>`）は出さず、代わりに 2 行目に「停止を記録できなかったため、snpa reply では回答できません。再開するには、issue に ai:ready を付け直してください」と出す。ラベル名は設定の値を使う。
- `stopId` のある停止には、これまでの決まりどおり回答のコマンドを出す。

出し分けは `stopId` の有無で決める。JSON の出力は変えない。
