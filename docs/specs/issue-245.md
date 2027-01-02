## 概要
`readStatus` は、`status.json` が無いときも、契約に合わないときも `null` を返す。合わないと、質問で止まった run の質問が消え、成功した run の PR は Draft のまま残る。どこにも理由が出ない。

公開済みの版の組み合わせでは起きない。契約の値（`phase`、`state` など）を増やしたときに、版が混ざると起きる。

## やること
- 「無い」と「読めない（理由つき）」を分ける
- 終わった run の `status.json` が読めなければ、`resume` できる `needs_human` で止める。理由と、snpa の版が混ざっていないかの確認を文に出す
- `docs/contract.md` に決まりを書く: 足すのは省ける項目とイベントの種類。`phase`、`state`、`kind` などの値を足すのは破壊的な変更で、読む側を先に公開する。`SCHEMA_VERSION` を上げると、今ある停止や回答も読めなくなる
- `docs/contract.md` に、差し替える CLI が対応する `doctor [--stack <name>]` を足す

## 完了の条件
- 知らない値のある `status.json` で、質問も PR も黙って失われず、人に渡る
- 知らない項目が増えただけなら、今と同じに動く


## 確定事項（Issue #245 / 承認: kaz）

### push-when-unreadable: 終わった run の status.json が読めず needs_human で止めるとき、作業ブランチを push しますか。読めないと、`error.code` が `TOKEN_IN_COMMIT`（push してはいけない失敗）かどうかを確かめられません。

終わった run の `status.json` が読めず `needs_human` で止めるときは、作業ブランチを push しない。停止の文に、push していないこと、`work` に未 push のコミットが残っている可能性があること、`ai:ready` を付け直すとそのコミットが作業ブランチから外れることを出す。

### unreadable-on-restart: `snpa start` の再起動後の復旧で、state が running の run に読めない status.json が残っているときは、sandbox を再開せず needs_human で止めますか。

`snpa start` の再起動後の復旧で、state が running の run に読めない `status.json` が残っているときは、sandbox を再開せず、終わった run と同じく `resume` できる `needs_human` で止める。理由と版の確認を文に出し、push しない扱いも同じにする。この確認は `status.json` を退避する前に行う。`status.json` が無いときは、今までどおり再開する。

### stalled-unreadable: 無応答で打ち切った run の status.json が読めないときは、これまでどおり自動で再試行しますか。それとも再試行せず needs_human で止めますか。

無応答で打ち切った run でも、`status.json` が読めないときは自動で再試行せず、`resume` できる `needs_human` で止める。停止の文には、無応答で打ち切ったことと、読めない理由の両方を出す。`status.json` が無いとき、または読めるときは、今までどおり再試行する。`docs/contract.md` の「無応答で止めた場合は、この判定によらず再試行する」に、この例外を書き足す。

### scope-run-and-clean: 「読めない」と「無い」の区別で、`snpa run`（前回の run の引き継ぎ）と `clean` の動作も変えますか。変えるなら、読めないときは理由を出して中止しますか。

`snpa run` と `clean` でも「読めない」と「無い」を分ける。`status.json` が読めないときは、どちらも何も変更せず、理由と、snpa の版が混ざっていないかの確認を出して失敗にする。`snpa start` から呼ばれた `clean` が失敗しても、`snpa start` は止めず、理由をログに出して後でやり直す。`status.json` が無いときの動作は変えない。読めないときに人が片付けられるように、run が動いていないことを確かめて `status.json` を消してから、もう一度 `clean` する、とエラーの文に出す。

### schema-version-on-new-value: docs/contract.md には「`phase` などの値を足すときは、破壊的な変更だが `SCHEMA_VERSION` は上げず、読む側を先に公開する」と書いてよいですか。

`docs/contract.md` に、`phase`、`state`、`kind` などの値の追加は破壊的な変更だが、例外として `SCHEMA_VERSION` は上げず、読む側を先に公開してから書く側を公開する、と書く。理由として、上げると今ある停止や回答も読めなくなることを添える。既存の「破壊的変更時に上げる」「後方互換が無いなら `SCHEMA_VERSION` を上げる」の記述と `schema.ts` のコメントも、この例外と矛盾しないように直す。
