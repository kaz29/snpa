# 認証が要る npm レジストリ

社内用のレジストリ、GitHub Packages、npm の private パッケージなどから依存を取得する設計（#104、[D104](decisions/D104-registry-token.md)）。
通信の制限は [egress.md](egress.md)、認証情報の扱いの原則は D25。

> **状態**: 実装済み。偽のレジストリを使う自動テストだけで確かめている。GitHub Packages での確認は未実施。

## 使い方

`stack.yaml` に書き、トークンはホストの環境変数に入れる。

```yaml
extends: node-pnpm
registries:
  - scope: "@my-org"
    host: "npm.pkg.github.com"
    tokenEnv: "MY_NPM_TOKEN"
```

```bash
export MY_NPM_TOKEN=...   # GitHub Packages なら、read:packages だけを付けた専用の classic PAT
snpa doctor --stack my-app
```

| 項目 | 内容 |
|---|---|
| `scope` | このレジストリから取得するスコープ。2 回は書けない |
| `host` | レジストリのホスト名。`allowHosts` に書かなくても 443 番への通信を許可する。`allowHosts` と同じ制限がある |
| `tokenEnv` | トークンを入れたホストの環境変数の**名前**。値は書かない。Claude と GitHub の認証の変数（`GITHUB_TOKEN` など）は指定できない。GitHub と npm のトークンの値の形（`ghp_…`、`npm_…` など）は断る |

- 3 つとも必須。同じ `host` に複数のスコープを書くなら、`tokenEnv` は同じにする
- `extends` のあるスタックで `registries` を書くと、継承元の `registries` は丸ごと置き換わる
- 環境変数が未設定か空なら、コンテナを用意する前に `REGISTRY_TOKEN_MISSING` で止まる
- `snpa doctor` は有無だけを確かめ、レジストリには問い合わせない
- `setup` が 401 か 403 で失敗したら、`host` と `tokenEnv` の名前をエラーに添える。実装中の依存の追加で失敗した場合は、AI が npm や pnpm のエラーを読む
- 同じスタックを使うプロジェクトは、同じトークンを使う。分けるなら、別の `tokenEnv` を書いたスタックを作る

対応するのは、Bearer トークンで認証する、インターネット上の HTTPS（443 番）のレジストリだけ。Basic 認証、HTTP、ほかのポート、独自の CA 証明書、LAN のレジストリ、スコープの無い既定のレジストリの差し替えには対応しない。

GitHub Packages で、`npm.pkg.github.com` のほかに `allowHosts` への追加が必要な宛先があるかは**未確認**。足りなければ、断った宛先がログとエラーに出る（[egress.md](egress.md)「宛先が足りないとき」）。

## 仕組み

```mermaid
flowchart LR
  H["ホストの CLI<br/>環境変数のトークン"] -- "docker exec の標準入力" --> F["tmpfs の preload.cjs"]
  subgraph W["作業用コンテナ"]
    F -- "NODE_OPTIONS=--require" --> N["npm / pnpm<br/>npm_config_… を足す"]
  end
  N -- "HTTPS（Bearer）" --> E["出口コンテナ"] --> R["レジストリ"]
  H -- "コミットと stash の前に<br/>値が無いか調べる" --> G["ホストの git"]
```

- トークンは、コンテナの tmpfs（`/run/snpa-registry/`）に標準入力で書く。引数、コンテナの環境変数、ラベルには出ないので、`docker inspect` で見えない。コンテナを再起動するたびに書き直す
- node の起動時に、`npm_config_@my-org:registry` と `npm_config_//<host>/:_authToken` を足す。環境変数は、リポジトリの `.npmrc` より優先される。`.npmrc` は書き換えないので、ロックファイルにはレジストリの URL だけが入る
- `.npmrc` に `//<host>/<パス>/:_authToken` のようなパス付きの行があると、npm はそちらを優先する。今の場所と上の階層の `.npmrc` を読み、同じキーも上書きする
- 重なる行が `${NODE_AUTH_TOKEN}` などを参照していて、その変数が無ければ、仮の値 `snpa-overridden` を入れる
- npm は環境変数の名前の `_` を `-` に変えるので、`_` を含むスコープは、npm のプロセスの引数にも足す（トークンは含まない）

### 制限
- `NODE_OPTIONS` を上書きして npm や pnpm を動かすと、設定が効かない。`stack.yaml` の `env` の `NODE_OPTIONS` には、後ろに足すので残る
- node で動かない道具（Bun、単体の実行ファイル版の pnpm）と、Yarn Berry には効かない
- pnpm 10.28.0 は、`.npmrc` に未定義の環境変数があると、そのファイル全体を読まない。`registries` と重なる行（同じスコープの対応、同じ `host` の認証）が参照する変数には仮の値を入れて避ける。重ならない行が未定義の変数を参照していれば、`registries` の取得はできるが、そのファイルのほかの設定は効かない

## トークンを外に出さない

| 場所 | 扱い |
|---|---|
| ログ、記録、エラーの文、PR | 値を `***` に置き換える。pnpm が出す先頭 4 文字も伏せる |
| コミット（中身、ファイル名、メッセージ）、指示書のコミット | 値があれば、コミットも push もせず、`TOKEN_IN_COMMIT`（再試行しない）。変更はすべて捨てる |
| 書きかけの stash | 値があれば、退避せずに、変更をすべて捨てる（中断や失敗の後も同じ） |

捨てるのはコミットされていない変更で、`.gitignore` などで無視されるファイルは残る。コンテナの中で作られたコミットを取り込む経路は無い（`.git` は読み取り専用）。

## 残るリスク
- **トークンは作業用コンテナの中の AI やスクリプトが読める**。盗まれると、そのトークンで読める private パッケージを読まれる。許可した宛先を通して外に送れる。権限を読み取りだけに絞り、専用のトークンを使う
- コミット前の検査は、**値がそのまま含まれる場合だけ**を見つける。base64 などに変換した値や、分割した値は検出できない。ログを伏せるのも同じ
- 環境変数の値を変えた後は、前の値を含む書きかけを検出できない
- 共通キャッシュには、取得した private パッケージが残る
- 共通キャッシュは、同じキャッシュを使う別の issue から改ざんされうる（[container.md](container.md)）。書き換えられた pnpm 本体（`/cache/corepack`）やパッケージは、作業用コンテナでトークンを読んで盗める。疑わしいときは、キャッシュの volume を消し、トークンを作り直す
