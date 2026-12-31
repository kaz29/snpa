## 概要
`config.yaml` / `config.json` の項目名を間違えても、黙って捨てて既定値で動く。例えば `repo.baseBrnach: develop` と書くと、`main` を起点に実装が進む。

## やること
- `Config` と、その中の `repo`、`sandbox`、`proposer`、`labels`、`git` で、知らない項目をエラーにする
- エラーには、項目の場所（例: `repo.baseBrnach`）と、そこに書ける項目の一覧を出す。書かれた値は出さない
- `auth` の今の動き（項目名も出さない）は変えない
- 廃止した項目（`approvers`、`sandbox.command`、`sandbox.cleanCommand`）の案内は残す

## 完了の条件
- 直下と、上の各項目の中の書き間違いで、起動が止まり、直し方が分かる
- `--check` と `--all` でも同じエラーになる
- `snpa init` が作る設定と、文書の設定例がそのまま通る
- 設定の文書に、知らない項目はエラーになることを書く

## 影響
今は無視されている余分な項目がある設定は、更新すると起動しなくなる。Release の説明に書けるよう、PR の本文にも書く。
