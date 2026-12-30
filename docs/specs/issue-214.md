関連: #86、#97

### 背景
CakePHP（DB は PostgreSQL）のリポジトリを snpa で動かしたい。同梱の `php-composer` の `composer:2` には、CakePHP 5 に必須の `intl` と、PostgreSQL につなぐ `pdo_pgsql` が無い。

PHP の版と拡張は案件ごとに違うので、イメージは利用者がビルドする。イメージが無いと動かない定義は同梱せず、写して使うサンプルとして置く。

### 置くもの
```text
examples/stacks/php-cakephp-postgres/
  Dockerfile       PHP 8.4 に git、unzip、Composer、intl、pdo_pgsql を足す
  stack.yaml
  conventions.md
```
```yaml
# stack.yaml
extends: php-composer
image: my-cakephp:8.4   # 隣の Dockerfile からビルドする
lint: composer cs-check # 無ければこの行を消す
env:
  DATABASE_TEST_URL: postgres://test:test@db/test
services:
  db:
    image: postgres:16-alpine
    env: { POSTGRES_USER: test, POSTGRES_PASSWORD: test, POSTGRES_DB: test }
    ready: pg_isready -h 127.0.0.1 -U test
conventions: conventions.md
```
`setup`、`test`、`depDirs`、`lockfiles`、`allowHosts` は `php-composer` から継承する。

使い方（snpa のリポジトリの直下で）:
```bash
docker build -t my-cakephp:8.4 examples/stacks/php-cakephp-postgres
mkdir -p ~/.snpa/stacks
cp -R examples/stacks/php-cakephp-postgres ~/.snpa/stacks/
snpa stacks validate php-cakephp-postgres
```

`conventions.md` には、`php-composer` の規約に加えて次を書く（`conventions` は置き換えになるため、元の内容も写す）。
- スキーマの変更は `config/Migrations` のマイグレーションで行う。適用済みの既存のものは書き換えない
- DB は CLI のテストのたびに空に戻る。テーブルは `tests/bootstrap.php` の `Migrator` が作る
- `config/app_local.php` はコミットしない

### 前提（文書に書く）
CakePHP 5 の `cakephp/app` のひな形に沿っていること。
- `composer.json` の `scripts` に `test` と `cs-check` がある
- `test` 接続が `DATABASE_TEST_URL` を読む
- `config/app_local.php` は、`composer install` の後の `App\Console\Installer::postInstall` が作る。無いリポジトリでは `setup` で用意する
- `tests/bootstrap.php` で `Migrator` を動かす。動かしていなければ、`test` にマイグレーションを含める

### 守ること
- `stacks/` には置かない。`stacks list`、`validate`、`doctor` の結果を変えない
- `packages/*/src` は変えない

### 完了の条件
- [ ] `pnpm test:stacks` で、サンプルの Dockerfile をビルドし、サンプルの `stack.yaml` をそのまま使って、小さな CakePHP のアプリ（テーブル 1 つ、マイグレーション、それを読み書きするテスト）の `setup`、テスト、lint、依存の追加が通る。断られた通信が無い
- [ ] そのテストが、SQLite ではなく PostgreSQL につながっていることを確かめている（`DATABASE_TEST_URL` が効かないと、ひな形は SQLite を使う）
- [ ] 同梱の 3 つのスタックのテストが、そのまま通る
- [ ] `docs/container.md`「PHP の版と拡張」と `docs/services.md` から案内し、使い方と前提を書く。`docs/cli-spec.md`「同梱のスタック」に、サンプルの場所と、同梱しない理由を書く

### マージの前後に人が確かめること
- 本物の Claude で、テーブルを 1 つ足す指示書の run を 1 回動かす。利用枠を使うので、先に承認を得る

### 確かめたこと、確かめていないこと
- 確かめた: 手元の `composer:2`（PHP 8.5.14）に `intl` と `pdo_pgsql` が無いこと。`cakephp/app` の 5.x のファイルが上の前提どおりであること（2026-12-30）
- 確かめていない: この Dockerfile と `stack.yaml` で実際に動くこと

### 対象外
- snpa が Dockerfile をビルドする機能
- npm の配布物にサンプルを入れること
- MySQL 用のサンプルと、CakePHP 4 以前


## 確定事項（Issue #214 / 承認: kaz）

### sample-composer-lock: `pnpm test:stacks` で使う小さな CakePHP アプリには、`composer.lock` をコミットしますか。コミットする場合、実装環境で作れないときは、誰がどうやって用意しますか（例: 人が Docker と Composer を使える環境で生成して足す）。

`pnpm test:stacks` で使う小さな CakePHP アプリには、`composer.lock` をコミットする。

- 実装では `composer.json`、アプリのコード、マイグレーション、テストを作る。`composer.lock` は手で書かず、無いことと下の生成手順を PR に書く。
- `composer.lock` は、Docker を使える環境を持つ人が、マージの前に生成して同じ PR に足す。サンプルの Dockerfile からビルドしたイメージ（PHP 8.4）を使い、アプリのディレクトリで次を実行する。
  ```bash
  docker run --rm -v "$PWD":/app -w /app my-cakephp:8.4 composer update --no-install --no-scripts
  ```
- lock を足した後に `pnpm test:stacks` が通ることを、マージの条件にする。
- 依存を更新するときも、同じ手順で lock を作り直してコミットする。
