# D105: Composer の認証情報は、読み取り専用のものを作業用コンテナに渡す

GitHub の非公開リポジトリ（`type: vcs`）と、認証が要る Composer リポジトリ（Private Packagist、Satis など。`type: composer`）から依存を取得する（#105）。

> **状態**: 実装済み。自動テストは偽のサーバーと本物の Composer を使う。**本物の GitHub と独自リポジトリでの動作は未確認**。

## 決定
- `stack.yaml` の `composerAuth` に書いた認証情報は、作業用コンテナに渡す。D25 の例外を、ここまで広げる。ほかの認証情報には広げない。中継コンテナは作らない
- Composer には、環境変数 `COMPOSER_AUTH`（JSON）で渡す。ホストの `COMPOSER_AUTH` は使わない
- GitHub は fine-grained PAT だけを認め、zip での取得だけに対応する
- 秘密の値がコミットや書きかけにあれば、コミットも退避もせずに捨てる（[D104](D104-registry-token.md) と同じ仕組み）

## 使い方

```yaml
extends: php-composer
composerAuth:
  - type: github
    tokenEnv: MY_COMPOSER_GITHUB_TOKEN
  - type: http-basic
    host: repo.example.com
    usernameEnv: MY_COMPOSER_USER
    passwordEnv: MY_COMPOSER_PASSWORD
  - type: bearer
    host: packages.example.com
    tokenEnv: MY_COMPOSER_TOKEN
```

| `type` | 必須の項目 | `COMPOSER_AUTH` の形 |
|---|---|---|
| `github` | `tokenEnv` | `{"github-oauth": {"github.com": "…"}}` |
| `http-basic` | `host`、`usernameEnv`、`passwordEnv` | `{"http-basic": {"<host>": {"username": "…", "password": "…"}}}` |
| `bearer` | `host`、`tokenEnv` | `{"bearer": {"<host>": "…"}}` |

- 書くのはホストの環境変数の**名前**だけ。Claude と GitHub の認証の変数（`GITHUB_TOKEN`、`GH_TOKEN`、`COPILOT_GITHUB_TOKEN` など）は指定できない。別の名前でも、値がそれらと同じなら `COMPOSER_AUTH_MISSING` で止まる（`usernameEnv` も調べる）。`gho_` で始まる値（`gh auth token` などの OAuth のトークン）も、ふつう書き込みができるので同じく止まる
- `host` の制限は `allowHosts` と同じ。大文字と小文字は区別しない
- 次は読み込み時にエラーになる: `type: github` が 2 つ以上、同じ `host` が 2 つ以上、`http-basic` か `bearer` の `host` が `github.com` かそのサブドメイン、`env` の `COMPOSER_AUTH`
- `extends` では、`composerAuth` は項目ごと置き換わる
- プロジェクトごとには分けない。分けるなら、別の環境変数を書いたスタックを作る
- 環境変数が未設定か空、`tokenEnv` か `passwordEnv` の値が 8 文字未満、`tokenEnv` の値に空白・改行・非 ASCII の文字がある、`type: github` の値が `github_pat_` で始まらないときは、コンテナを用意する前に `COMPOSER_AUTH_MISSING` で止まる（再試行しない）。`snpa doctor` も同じことを確かめる。GitHub やリポジトリには問い合わせないので、有効かと権限は分からない

### GitHub のトークン
- 専用の fine-grained PAT を作り、対象を必要なリポジトリに絞り、権限は **Contents の Read-only だけ**にする。余分な権限が付いているかは、snpa からは確かめられない
- 読めるのは、1 つの所有者（個人か組織）の非公開リポジトリだけ。複数の所有者にまたがる場合は対応しない
- Composer は、公開パッケージの取得でも `api.github.com` にこのトークンを送る。無効なトークンだと、公開パッケージも取得できなくなる

### 対応する範囲
- `composer.json` の URL は、`https://github.com/<所有者>/<名前>` と `git@github.com:<所有者>/<名前>.git` のどちらでもよい。どちらも Composer が GitHub の API を使う
- git での取得（`--prefer-source`、`preferred-install: source`、`type: git`）には対応しない。`github.com` を許可すると、コードを push で持ち出す経路が増えるため。`composer.lock` の `source` に SSH の URL が入るのは、Composer の普段の動作なので、そのままにする
- 自動で通信を許可するのは、`host` の 443 番と、`type: github` の `api.github.com`、`codeload.github.com` の 443 番だけ。zip が別のホストにあるときは `allowHosts` に書く。そのホストにも認証が要るなら `composerAuth` にも書く
- LAN、HTTP、443 以外のポート、独自の CA 証明書、GitHub Enterprise Server には対応しない
- リポジトリの `auth.json` は書き換えない。同じ種類で同じホストなら `composerAuth` が優先され（Composer は `COMPOSER_AUTH` を後に読む）、重ならない設定はそのまま効く。同じホストに違う種類の認証がある場合の動作は保証せず、検出もしない

### 取得に失敗したとき
`setup` が `composerAuth` の宛先の 401、403、404 で失敗したら、認証か権限の可能性と、`host`（GitHub は `github.com`）、環境変数の名前をエラーに添える。GitHub は読む権限の無い非公開リポジトリに 404 を返し、Composer は SSH での clone を試して `Failed to clone the git@github.com:… repository` で失敗するので、この場合にも添える。実装中の依存の追加の失敗は、AI が Composer の出力をそのまま読み、それだけでは run を失敗にしない。

## 渡し方

```mermaid
flowchart LR
  H["ホストの CLI<br/>環境変数の認証情報"] -- "docker exec の標準入力" --> F["tmpfs の auth.json<br/>（/run/snpa-composer/）"]
  subgraph W["作業用コンテナ"]
    F -- "起動するシェルが読み、<br/>COMPOSER_AUTH にする" --> C["setup / test / Claude<br/>→ composer"]
  end
  C -- "HTTPS" --> E["出口コンテナ"] --> R["api.github.com<br/>Composer リポジトリ"]
  H -- "コミットと stash の前に<br/>値が無いか調べる" --> G["ホストの git"]
```

- 値は引数、コンテナの環境変数、ラベルに出ないので、`docker inspect` で見えない。コンテナを再起動するたびに書き直す
- `composerAuth` があるときは、作業用コンテナで起動するすべてのコマンドを、`/bin/sh` でファイルを読んで `COMPOSER_AUTH` を足してから実行する。無いスタックには何も足さない

## 認証情報を外に出さない
- 秘密として扱うのは、`tokenEnv` と `passwordEnv` の値。`usernameEnv` の値は、`token` などのありふれた文字列のことがあるので、対象にしない
- 値そのものと、JSON の文字列としてエスケープした値（非 ASCII の文字を `\uXXXX` にした形を含む）の両方を、伏せ字と、コミット前の検査の対象にする。`passwordEnv` の値の末尾に空白や改行が混ざっていたら、それを除いた形（8 文字以上の場合）も対象にする。`composer config` で `auth.json` に書かれた場合も、ここで止まる（`TOKEN_IN_COMMIT`）。書きかけは、どの経路でも stash に退避せず、すべて捨てる

## 理由
- Claude も実装中に依存を足すので、`setup` の間だけ渡す方法では足りない
- classic PAT で非公開リポジトリを読むには、書き込みもできる `repo` 権限が要る
- `COMPOSER_AUTH` は、リポジトリの `auth.json` を書き換えずに優先できる
- PHP には node の preload に当たる手軽な仕組みが無いので、起動するシェルで読み込む

## 選ばなかった案
- **中継コンテナで、送るときだけ認証情報を付ける**: D25 を守れるが、zip の URL の扱いを含めて作りが大きい
- **`docker run -e` や `docker exec -e` で渡す**: `docker inspect` や、ホストのプロセス一覧に出る
- **`COMPOSER_HOME` の `auth.json` に書く**: リポジトリの `auth.json` に負ける

## 残るリスク
- **認証情報は、作業用コンテナの中の AI やスクリプトが読める**。盗まれると、そのトークンで読める非公開のコードを読まれる。許可した宛先を通して外に送れる
- コミット前の検査と伏せ字は、base64 などに変換した値や、分割した値は検出できない。HTTP Basic のヘッダーも base64 になる
- 環境変数の値を変えた後は、前の値を含む書きかけを検出できない
- 共通キャッシュには、取得した非公開のパッケージが残る。同じキャッシュを使う別の issue から改ざんされうる（[container.md](../container.md)）
