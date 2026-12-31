Composer で、認証が要る場所から依存を取得できるようにする。

blocked by #104（トークンの渡し方、コミット前の検査、伏せ字、書きかけの破棄の仕組みを使う）

対象は次の 2 つ。両方を 1 つの PR で対応する。
1. **GitHub の非公開リポジトリ**: `composer.json` の `repositories` に `type: vcs` で書き、タグを版として使う
2. **独自の Composer リポジトリ**: `type: composer` で書く（Private Packagist、Satis など）。HTTP Basic か Bearer で認証する

以下は決定済み。#104 と同じ動作は、#104 の実装と文書（`docs/specs/issue-104.md` の「確定事項」）に合わせる。食い違うときは、この本文を優先する。

## 渡し方
- 読み取り専用の認証情報を、作業用コンテナに渡す。中継コンテナは作らない
- D25 と `AGENTS.md`「安全」の例外を、`composerAuth` の認証情報にも広げる。ほかの認証情報には広げない
- Composer には、環境変数 `COMPOSER_AUTH`（JSON）で渡す。コンテナに入れる方法は #104 と同じ仕組みを使い、値をコマンドの引数や `docker inspect` に出さない
- `setup` と、実装中の依存の追加の両方で使えるようにする
- `composerAuth` が無いスタックには `COMPOSER_AUTH` を渡さない。ホストの `COMPOSER_AUTH` は使わない

## 設定
`stack.yaml` に、省略できる項目 `composerAuth` を足す。npm 用の `registries` は変えない。

```yaml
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

- 書くのはホストの環境変数の名前だけ。値は書かせず、エラーの文にも書かれた値を出さない
- 使えない環境変数の名前は、`registries` の `tokenEnv` と同じ（Claude の認証情報と `GITHUB_TOKEN`）に、`GH_TOKEN` を加える
- `host` の制限は `allowHosts` と同じ。大文字と小文字は区別しない
- 次は `stack.yaml` の読み込み時にエラーにする。`extends` を使う場合は、継承後の設定で調べる
  - `type: github` が 2 つ以上ある、または同じ `host` が 2 つ以上ある
  - `http-basic` か `bearer` の `host` が `github.com` かそのサブドメイン（GitHub は `type: github` だけで扱う）
  - `env` に `COMPOSER_AUTH` を書いている（`composerAuth` が無くても）
- `extends` では、`registries` と同じく項目ごと置き換える
- プロジェクトごとには分けない。分けたいときは、別の環境変数を書いたスタックを用意する

## 起動前の確認
次は、変数名を示すエラーにして、コンテナを用意せずに止める。再試行しない。`snpa doctor` でも NG にする。
- 環境変数が未設定か空
- `tokenEnv` か `passwordEnv` の値が 8 文字未満（検査と伏せ字で、無関係な文字列に一致するため）
- `type: github` の値が `github_pat_` で始まらない

`snpa doctor` は、GitHub やリポジトリに問い合わせない。問題が無ければ OK にし、有効かと権限は確かめていないことを表示する。

## GitHub のトークン
- fine-grained PAT だけを認める。classic PAT で非公開リポジトリを読むには、書き込みもできる `repo` 権限が要るため
- 専用のトークンを作り、対象を必要なリポジトリに絞り、権限は Contents の Read-only だけにするよう、文書に書く。余分な権限が付いているかは確かめられないことも書く
- 1 つのトークンで読めるのは、1 つの所有者（個人か組織）の非公開リポジトリだけ。複数の所有者にまたがる場合は対応しない
- Composer は、公開パッケージの取得でも `api.github.com` にこのトークンを送る。無効なトークンだと公開パッケージも取得できなくなることを、文書に書く

## 通信
- `http-basic` と `bearer` の `host` は、`allowHosts` に書かなくても 443 番を許可する
- `type: github` では、`api.github.com` と `codeload.github.com` の 443 番を許可する。`github.com` は許可しない
- 自動で許可するのはこれだけ。zip が別のホストにあるときは `allowHosts` に書く。そのホストにも認証が要るなら、`composerAuth` にも書く
- LAN、HTTP、443 以外のポート、独自の CA 証明書、GitHub Enterprise Server には対応しない

## zip での取得だけに対応する
- git での取得（`--prefer-source`、`preferred-install: source`、`type: git`）には対応しない。`github.com` を許可すると、コードを push で持ち出す経路が増えるため
- `composer.json` の URL は、`https://github.com/<所有者>/<名前>` と `git@github.com:<所有者>/<名前>.git` のどちらでも取得できるようにする（どちらも Composer が GitHub の API を使う）
- `composer.lock` の `source` に SSH の URL が入るのは、Composer の普段の動作なので、そのままにする

## リポジトリの `auth.json` と重なるとき
- 同じ種類で同じホストなら、`composerAuth` を優先する（Composer は `COMPOSER_AUTH` を `auth.json` より後に読む）
- リポジトリの `auth.json` は書き換えない。重ならない設定は、そのまま効く
- 同じホストに違う種類の認証が書かれている場合の動作は保証しない。文書に書くだけで、検出はしない

## 認証情報を外に出さない
- 秘密として扱うのは `tokenEnv` と `passwordEnv` の値。`usernameEnv` の値（`token` など、ありふれた文字列のことがある）は、検査と伏せ字の対象にしない
- コミット前の検査、作業用コンテナで作られたコミットの検査、エラーの出し方、再試行しない失敗は、#104 と同じ仕組みに載せる。`composer config` で `auth.json` に書かれた場合も、ここで止まる
- 書きかけに値が含まれていたら、どの経路（コミット前の検査での失敗、中断、強制終了、ほかの失敗、再開時）でも、stash に退避せず、変更をすべて捨てる
- ログ、記録、エラーの文、`docker inspect`、`composer.lock`、コミット、PR に出さない
- 検査と伏せ字は、値そのものと、JSON の文字列としてエスケープした値の両方を対象にする（`auth.json` と `COMPOSER_AUTH` では、記号がエスケープされることがある）
- base64 などに変換した値や分割した値は検出できない。HTTP Basic のヘッダーも base64 になる。残るリスクとして文書に書く

## 取得に失敗したとき
- `setup` が、`composerAuth` の宛先の 401、403、404 で失敗したら、認証に失敗したか、権限が足りない可能性があることと、`host`（GitHub は `github.com`）、環境変数の名前をエラーに添える
- GitHub は、読む権限の無い非公開リポジトリに 404 を返す。Composer はその後 SSH での clone を試し、`Failed to clone the git@github.com:… repository` で失敗する。この場合にも同じ説明を添える
- 宛先と関係の無い失敗には、説明を付けない
- 実装中の依存の追加での失敗は、Composer の出力を AI がそのまま読めるようにし、それだけでは run を失敗にしない

## テスト
本物の GitHub や外部のリポジトリは呼ばない。snpa のコンテナの中では Docker も Composer も使えないので、Composer を動かすテストは PR の CI で確かめる。手元で動かせないことは、止まる理由にしない。

- [ ] 設定の検証、継承、起動前の確認、doctor（Docker 不要）
- [ ] 偽のサーバーと本物の Composer で、3 つの種類それぞれについて、`setup` と実装中の `composer require` ができる（Docker が必要）
- [ ] GitHub の 2 つの URL の書き方で取得でき、`github.com` にはつながない
- [ ] 同じ種類で同じホストの `auth.json` があっても `composerAuth` で取得でき、`auth.json` は変わらない
- [ ] 401、403、404 での `setup` の失敗に説明が付き、無関係の失敗には付かない
- [ ] 値が `composer.lock`、`docker inspect`、記録、コミット、stash、PR に出ない。エスケープが要る記号を含むパスワードでも確かめる
- [ ] `composerAuth` の無いスタックの動作は変わらない

## 文書
- [ ] `docs/decisions/D105-composer-auth.md` に、決定と理由、渡し方の図、残るリスク（盗まれると、そのトークンで読める非公開のコードを読まれる）を書く
- [ ] D25 と `AGENTS.md`「安全」の例外、`docs/cli-spec.md`（設定）、`docs/egress.md`（通信）を直す
- [ ] 本物の GitHub と独自リポジトリでの動作は「未確認」と書く。本物での確認は、マージの前後に人が行う

## 対象外
中継コンテナ、GitLab と Bitbucket、クライアント証明書、独自のヘッダー、GitHub App のトークン、同じスタックの中でのプロジェクトごとの使い分け

関連: #104、#17、#49

---
_Generated by [Claude Code](https://claude.com/claude-code)_
