# 認証が要る npm レジストリ

社内用のレジストリ、GitHub Packages、npm の private パッケージなどから依存を取得する設計（#104、[D104](decisions/D104-registry-token.md)）。
通信の制限は [egress.md](egress.md)、認証情報の扱いの原則は D25。

> **状態**: 実装済み。自動テストは偽のレジストリを使う。GitHub Packages の実物では、作業用コンテナでの依存の追加と、ロックファイルからの入れ直しを、npm と pnpm 10・11・12（corepack 経由）で確かめた。Claude を使う run 全体は、実物では未確認。

## 使い方

`stack.yaml` に書き、トークンはホストの環境変数に入れる。

```yaml
extends: node-pnpm
registries:
  - scope: "@my-org"
    host: "npm.pkg.github.com"
    tokenEnv: "MY_NPM_TOKEN"
allowHosts: # 書くと継承元の一覧は置き換わるので、すべて書く
  - registry.npmjs.org
  - pkg-npm.githubusercontent.com # GitHub Packages が tarball を配る宛先
```

```bash
export MY_NPM_TOKEN=...   # GitHub Packages なら、read:packages だけを付けた専用の classic PAT
snpa doctor --stack my-app
```

| 項目 | 内容 |
|---|---|
| `scope` | このレジストリから取得するスコープ。2 回は書けない |
| `host` | レジストリのホスト名。`allowHosts` に書かなくても 443 番への通信を許可する。`allowHosts` と同じ制限がある |
| `tokenEnv` | トークンを入れたホストの環境変数の**名前**。値は書かない。Claude と GitHub の認証の変数（`GITHUB_TOKEN`、`GH_TOKEN`、`COPILOT_GITHUB_TOKEN` など）は指定できない。GitHub と npm のトークンの値の形（`ghp_…`、`npm_…` など）と、英字と数字の混ざった 16 文字以上の部分（`_` 区切り）を含むものは、値の書き間違いと見なして断る。英字だけの値は見分けられず、エラーの文に出る |

- 3 つとも必須。同じ `host` に複数のスコープを書くなら、`tokenEnv` は同じにする
- `extends` のあるスタックで `registries` を書くと、継承元の `registries` は丸ごと置き換わる
- 環境変数が未設定か空、または 16 文字未満なら、コンテナを用意する前に `REGISTRY_TOKEN_MISSING` で止まる。短い値は、関係のない文字列まで伏せ字や検査の対象にするため
- 値が Claude や GitHub の認証の変数と同じときも、別の名前であっても `REGISTRY_TOKEN_MISSING` で止まる。前後の空白と改行の違いは無視する。値の一部だけが同じものや、変換した値は見つけない
- `gho_` で始まる値も `REGISTRY_TOKEN_MISSING` で止まる。`gh auth token` などの OAuth のトークンは、ふつうリポジトリに書き込め、gh の保存先にだけあると、環境変数と比べても見つからないため
- `snpa doctor` も同じことを確かめる。値が有効かは、レジストリに問い合わせないので分からない
- `setup` が 401 か 403 で失敗したら、`host` と `tokenEnv` の名前をエラーに添える。実装中の依存の追加で失敗した場合は、AI が npm や pnpm のエラーを読む
- 同じスタックを使うプロジェクトは、同じトークンを使う。分けるなら、別の `tokenEnv` を書いたスタックを作る

対応するのは、Bearer トークンで認証する、インターネット上の HTTPS（443 番）のレジストリだけ。Basic 認証、HTTP、ほかのポート、独自の CA 証明書、LAN のレジストリ、スコープの無い既定のレジストリの差し替えには対応しない。

GitHub Packages は、tarball の取得を `pkg-npm.githubusercontent.com` に転送する。`allowHosts` に足さないと、認証が通っても 403 などで失敗する。ほかのレジストリでも、宛先が足りなければ、断った宛先がログとエラーに出る（[egress.md](egress.md)「宛先が足りないとき」）。

## 仕組み

```mermaid
flowchart LR
  H["ホストの CLI<br/>環境変数のトークン"] -- "docker exec の標準入力" --> F["tmpfs の preload.cjs"]
  subgraph W["作業用コンテナ"]
    F -- "NODE_OPTIONS=--require" --> N["npm / pnpm / corepack<br/>npm_config_… と<br/>pnpm_config__auth を足す"]
  end
  N -- "HTTPS（Bearer）" --> E["出口コンテナ"] --> R["レジストリ"]
  H -- "コミットと stash の前に<br/>値が無いか調べる" --> G["ホストの git"]
```

- トークンは、コンテナの tmpfs（`/run/snpa-registry/`）に標準入力で書く。引数、コンテナの環境変数、ラベルには出ないので、`docker inspect` で見えない。コンテナを再起動するたびに書き直す
- node の起動時に、`npm_config_@my-org:registry` と `npm_config_//<host>/:_authToken` を足す。環境変数は、リポジトリの `.npmrc` より優先される。`.npmrc` は書き換えないので、ロックファイルにはレジストリの URL だけが入る
- pnpm 11 からは、スコープの対応を `npm_config_…` から読まない。`pnpm_config__auth`（スコープの対応とトークンの JSON）も足す。pnpm 12 は node で動かないが、node で動く corepack から起動すれば、環境変数が引き継がれる
- `.npmrc` に `//<host>/<パス>/:_authToken` のようなパス付きの行があると、npm はそちらを優先する。今の場所と、`--prefix`、`-C`、`--dir` で指定した場所と、それぞれの上の階層の `.npmrc` を読み、同じキーも上書きする
- 重なる行が `${NODE_AUTH_TOKEN}` などを参照していて、その変数が無ければ、仮の値 `snpa-overridden` を入れる
- npm は環境変数の名前の `_` を `-` に変えるので、`_` を含むスコープは、npm のプロセスの引数にも足す（トークンは含まない）

### 制限
- `NODE_OPTIONS` を上書きして npm や pnpm を動かすと、設定が効かない。`stack.yaml` の `env` の `NODE_OPTIONS` には、後ろに足すので残る
- node を通さずに起動する道具と、Yarn Berry には効かない。Bun、単体の実行ファイル版の pnpm、`npm install -g` などで入れて直接起動する pnpm 12 が当たる。pnpm 12 は corepack で動かす（同梱の `node-pnpm` は corepack を使う）
- npm と、corepack で動かす pnpm 10.28.0、11.29.1、12.31.0 で、取得と 401・403 の説明を自動テストで確かめている。Node.js は 10 以上で読み込める
- pnpm 10.28.0 は、`.npmrc` に未定義の環境変数があると、そのファイル全体を読まない。`registries` と重なる行（同じスコープの対応、同じ `host` の認証）が参照する変数には仮の値を入れて避ける。重ならない行が未定義の変数を参照していれば、`registries` の取得はできるが、そのファイルのほかの設定は効かない

## トークンを外に出さない

| 場所 | 扱い |
|---|---|
| ログ、記録、エラーの文、PR | 値を `***` に置き換える。pnpm が出す先頭 4 文字も伏せる |
| コミット（中身、ファイル名、メッセージ）、指示書のコミット | 値があれば、コミットも push もせず、`TOKEN_IN_COMMIT`（再試行しない）。オーケストレーターも、停止の前の push をしない。変更はすべて捨て、検査のために git に入れた中身も消す |
| 書きかけの stash | 値があれば、退避せずに、変更をすべて捨てる（中断や失敗の後も同じ） |

git の中身は `git prune` で消す。消えなければ、clone の場所と消し方（`git gc --prune=now`）を知らせる。消す前に、対象の SHA を clone の `.git/snpa-unerased` に記録し、消えたことを確かめてから記録を消す。途中で止まったり、消せなかったりしたら、次の起動で消し直し、消えるまで知らせる。検査より前の段階で git に入り、AI が自分で取り除いた値は、検査で見つからないので、git が掃除するまでホストの clone に残りうる。push はされない。

捨てるのはコミットされていない変更で、`.gitignore` などで無視されるファイルは残る。コンテナの中で作られたコミットを取り込む経路は無い（`.git` は読み取り専用）。

## 残るリスク
- 書き込みのできるトークンでも、sandbox が受け取った Claude や GitHub の認証の変数と値が違い、`gho_` で始まらなければ見つけられない。権限の広い別の PAT や、オーケストレーターが取り除いた共通の `GITHUB_TOKEN` の値を、スタックの `env` に直接書いた場合など
- **トークンは作業用コンテナの中の AI やスクリプトが読める**。盗まれると、そのトークンで読める private パッケージを読まれる。許可した宛先を通して外に送れる。権限を読み取りだけに絞り、専用のトークンを使う
- コミット前の検査は、**値がそのまま含まれる場合だけ**を見つける。base64 などに変換した値や、分割した値は検出できない。ログを伏せるのも同じ
- 環境変数の値を変えた後は、前の値を含む書きかけを検出できない
- 共通キャッシュには、取得した private パッケージが残る
- 共通キャッシュは、同じキャッシュを使う別の issue から改ざんされうる（[container.md](container.md)）。書き換えられた pnpm 本体（`/cache/corepack`）やパッケージは、作業用コンテナでトークンを読んで盗める。疑わしいときは、キャッシュの volume を消し、トークンを作り直す
