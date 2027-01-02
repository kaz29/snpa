# D201: 設定は YAML にして snpa init で作り、追跡された既定の設定は読まない

## 決定
- `snpa start` の設定は YAML として読む（JSON も読める）。指定が無ければ、リポジトリの直下の `.snpa/config.yaml`
- 指定なしで読むファイルが Git に追跡されていたら、読まずに止める。大文字と小文字の違い、OS が同じ名前とみなす文字の違い（macOS の `ſ` と `s` など）、シンボリックリンク、サブモジュールも追跡とみなす。確かめられないときも止める
- `snpa init` は、推測が要るものは書かない。`origin` が github.com でない、URL に認証情報がある、既定のブランチをリモートに問い合わせられない、のいずれかなら作らない
- `cloneUrl` には、`git config` の `remote.origin.url` の値を書く（`url.*.insteadOf` で書き換える前の値）

後の決定: 複数のリポジトリをまとめて動かすときは、設定を `~/.snpa/projects` に置く（[D206](D206-start-all.md)、[D207](D207-init-project.md)）。設定の知らない項目はエラーにする（[D239](D239-unknown-config-keys.md)）。

## 理由
- スタックの定義は YAML なので、形式をそろえる。コメントも書ける
- 設定の `proposer.command` と `sandbox.cli` はホストで実行する。指定なしで読むと、リポジトリや AI の PR に入った設定が、人の知らないうちに実行される
- `apiBase` を推測すると、SSH の別名などで、誤った相手にトークンを送ることがある
- 手元の `origin/HEAD` は、clone した後に更新されない
- `insteadOf` が URL にトークンを足す設定があるので、書き換えた後の値は書かない。書き換えは、clone のときに git が行う

## 選ばなかった案
- **追跡された設定は、警告して読む**: 読んだ時点で実行できるので、止める
- **設定をリポジトリの外（`~/.snpa`）に置く**: 対象リポジトリとの対応を別に持つ必要がある

## 残ること
- `url.*.insteadOf` の別名（`gh:owner/repo` など）の `origin` では、`snpa init` は作らずに止まる
- `-f` や位置引数で指定した設定は、追跡されていても読む。指定した人が中身を確かめる

## 関連
- 実装: `packages/orchestrator/src/init.ts`、`default-config.ts`、`start.ts`
- 指示書: [docs/specs/issue-201.md](../specs/issue-201.md)
