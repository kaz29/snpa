# テストに必要な付随サービス（DB など）

MySQL や Redis などが要るテストを動かすため、`stack.yaml` に書いたサービスを run ごとに起動する設計（#87、D38）。
コンテナ全体の構成は [container.md](container.md)、外への通信の制限は [egress.md](egress.md)、スタック定義は [cli-spec.md](cli-spec.md)「スタック定義」。

> **状態**: 実装済み（書き方と検証は #97、起動と作り直しは #98）。本物の Claude でも確認済み（下記「本物の Claude での確認」）。

## 要点
1. サービスは、作業用コンテナと同じ**外に出られないネットワーク**に置く。作業用コンテナからは、付けた名前（`db` など）でつなぐ
2. **CLI がテストを実行する直前に、毎回コンテナごと作り直す**。データは残らない
3. そのため、テーブルの作成は `setup` ではなく **`test` に含める**。`setup` に書くと、サービスがまだ無いのでその場で失敗する

## 構成

```mermaid
flowchart LR
  subgraph Int["snpa-net-…（外に出られない）"]
    W["作業用コンテナ<br/>Claude、Bash、setup、テスト"]
    DB["db<br/>mysql:8.4"]
    R["redis<br/>redis:7-alpine"]
    W -- "db:3306" --> DB
    W -- "redis:6379" --> R
  end
  W --> P["中継・出口コンテナ"] --> X["外（許可した宛先だけ）"]
  DB -. "経路が無い" .-x X2["外、ホスト、LAN"]
```

- ポートはホストに公開しない。ホストで同じポートの DB が動いていてもぶつからない
- ネットワークもコンテナも run ごとに別なので、並行する run でデータが混ざらない
- サービス用のネットワークは分けない。Docker のアドレスの枠（既定で 30 個ほど）を倍の速さで使い切るため

## 設定

```yaml
# ~/.snpa/stacks/my-app/stack.yaml
extends: node-pnpm
test: pnpm db:migrate && pnpm test   # テーブルの作成は test に含める
env: { DATABASE_URL: "mysql://test:test@db:3306/app" }
services:
  db:                                # この名前でつなぐ
    image: mysql:8.4
    env: { MYSQL_DATABASE: app, MYSQL_USER: test, MYSQL_PASSWORD: test, MYSQL_ROOT_PASSWORD: test }
    ready: mysqladmin ping -h 127.0.0.1 -utest -ptest --silent
  redis:
    image: redis:7-alpine
    ready: redis-cli ping
```

| 項目 | 必須 | 内容 |
|---|---|---|
| サービス名 | — | 英小文字で始まり、英小文字、数字、`-` だけ。63 文字まで、末尾の `-` は不可（ホスト名の規則）。`localhost`、`claude-proxy`、`egress-proxy` は使えない |
| `image` | はい | 手元にあれば、更新は確かめない（スタックの `image` と同じ） |
| `ready` | はい | サービスのコンテナの中で `sh -c` で繰り返し実行し、0 で終われば起動完了とする |
| `env` | いいえ | サービスのコンテナに渡す環境変数。使えない名前はスタックの `env` と同じ |
| `limits` | いいえ | `memory`（既定 `2g`）と `pids`（既定 512）。書き方はスタックの `limits` と同じ（[container.md](container.md)「コンテナの上限」） |

- ポートの公開、ホストのマウント、権限の追加は書けない。知らない項目はエラーにする
- 接続先は自動では渡さない。変数の名前も形式もリポジトリごとに違うので、スタックの `env` に書く
- `NO_PROXY` には、CLI がサービス名を自動で足す。書かせると、HTTP で話すサービス（Elasticsearch など）で設定漏れが起きる
- `ready` では、`127.0.0.1` のように TCP でつなぐ。公式の PostgreSQL と MySQL のイメージは、初期化の間だけ仮のサーバーをソケットで動かすので、ソケットで確かめると早すぎる段階で成功することがある
- 実装中の Claude には、使えるサービスの名前とイメージ、CLI のテストの前に空に戻ることを伝える

### パスワード
**使い捨ての値だけを書く**。本物の DB のパスワードを書かない。`docker inspect` で見え、作業用コンテナの AI も読める。
値を見て本物かどうかは判別できないので、検証はしない。サービスには同じ run のコンテナからしか届かないので、`test` のような単純な値でよい。

### 継承（`extends`）
サービス名ごとに、**丸ごと**置き換える。中の項目は結合しない。
継承元にできるのは同梱のスタックだけで（D37）、今の同梱のスタックに `services` は無い。次の例は、同梱のスタックに `services` を足したときに効く規則。

```yaml
extends: some-stack   # db と redis がある、同梱のスタック
services:
  db: { image: "postgres:16-alpine", ready: "pg_isready -h 127.0.0.1 -U test", env: { POSTGRES_USER: test, POSTGRES_PASSWORD: test } }  # db を置き換える
  redis: null    # redis を外す。書かなかったサービスは、継承元のまま
```

`env` のようにサービスの中までキー単位で重ねると、MySQL を PostgreSQL に替えたときに `MYSQL_…` が残る。

CakePHP + PostgreSQL で使う例は [examples/stacks/php-cakephp-postgres](../examples/stacks/php-cakephp-postgres)。使い方と前提は [container.md](container.md)「PHP の版と拡張」。

## Prisma を使うサンプル
PostgreSQL と Prisma を使う Node.js のリポジトリでは、次のサンプルを写して使う。どちらも `node-npm` を継承し、イメージはそのまま（Dockerfile は要らない）。

| サンプル | 対象 | CLI のテスト |
|---|---|---|
| [examples/stacks/nestjs-prisma](../examples/stacks/nestjs-prisma) | NestJS | `prisma generate`、`prisma migrate deploy`、`npm test`、`npm run test:e2e` |
| [examples/stacks/nextjs-prisma](../examples/stacks/nextjs-prisma) | Next.js | `prisma generate`、`prisma migrate deploy`、`npm test` |

```bash
mkdir -p ~/.snpa/stacks
cp -R examples/stacks/nestjs-prisma ~/.snpa/stacks/
snpa stacks validate nestjs-prisma
```

`prisma generate` は `setup` ではなく `test` に書く。`setup` はロックファイルが同じなら省かれ、スキーマの変更が反映されないため。
Prisma のために許可する宛先と、止める利用統計は [egress.md](egress.md)「Prisma を使うときの通信先」。

### 前提
- Prisma 7。`prisma.config.ts` の `datasource.url` と、クライアントに渡すアダプターが、どちらも `DATABASE_URL` を読む
- Prisma 6 では、設定の書き方は違うが、`allowHosts` と `test` は応用できる見込み。Prisma 8 はコマンドが違うので、このサンプルは使えない
- `package.json` の `scripts` に `test` と `lint` がある。NestJS では `test:e2e` もある。`create-next-app` は `test` を作らないので、自分で足す
- pnpm なら `extends: node-pnpm` に替え、`test` も `pnpm` のコマンドにする（この形は未確認）

### マイグレーションを作れないとき
`prisma migrate dev` は、次の場合に実装中の Claude では使えない（Prisma 7.10.1 で確認）。どちらも、直し方をサンプルの `conventions.md` に書いてある。

| 場合 | 起きること | 直し方 |
|---|---|---|
| 適用済みのマイグレーションを編集した。前の CLI のテストで適用されたものを含む | reset を求めて止まる | 編集も削除もせず、新しいマイグレーションを足す |
| 一意制約の追加など、データを失いうる変更をした | 端末が無いので確認を求められず、失敗する。`--create-only` でも同じ | `prisma migrate diff --script` で SQL を作り、新しいマイグレーションとして置く |

`migrate diff` の指定は Prisma 7 のもの。Prisma 6 では違うので、写した `conventions.md` を直す。

### 確かめること
`packages/sandbox/test/stacks/examples-prisma.test.ts`（`pnpm test:stacks`）は、2 つのサンプルの `stack.yaml` をそのまま使い、Prisma 7 の小さなアプリの `setup`、テスト、lint、依存の追加、`migrate diff` によるマイグレーションの作成を、本物の PostgreSQL と制限付きの通信で動かす。断られた通信があれば失敗する。
本物の Claude での run と、`next/font/google` を使うビルドは、確かめていない。

## いつ起動し、いつ作り直すか

```mermaid
sequenceDiagram
  participant C as CLI
  participant W as 作業用コンテナ
  participant S as サービス
  C->>W: 起動して setup（サービスはまだ無い）
  C->>S: 起動し、ready を待つ
  C->>W: 既存のテストを確認
  loop test_impl / prod_impl
    C->>W: Claude が実装する
    W->>S: Claude が自分でテストを動かす（データが変わる）
    C->>W: 残ったプロセスを止める。ロックファイルが変わっていれば setup
    C->>S: 作り直し、ready を待つ
    C->>W: CLI がテストを実行（合否を決める）
  end
  C->>S: コンテナとデータを消す
```

具体例:

| 場面 | 起きること |
|---|---|
| Claude がマイグレーションを適用した後、同じファイルを書き直した | CLI のテストでは空の DB に最初から適用するので、書き直した内容で判定できる |
| Claude が手でテーブルを足し、マイグレーションを書き忘れた | CLI のテストではそのテーブルが無く、失敗する |
| 前のテストの行が残っていて、件数の確認が合わない | CLI のテストの前に消えるので起きない |
| Claude が作業を始めるとき | 直前の CLI のテストが残したデータがある。空に戻したければ、Claude が自分で消す |
| `setup` に `pnpm db:migrate` を書いた | 名前解決に失敗し、`SETUP_FAILED` になる。`services` があるときは「サービスは setup の後に起動します。テーブルの作成などは test に含めてください」とエラーに足す |

- lint の前には作り直さない
- 起動してから作業用コンテナで何も実行していなければ、空のままなので作り直しを省く（最初の起動の直後に、既存のテストを確認するとき）
- 作り直すのは CLI のテストの前だけ。Claude の作業の前にも行うと、待ち時間が倍になる
- 複数のサービスは同時に起動する

### 方式の比較

| 案 | 判断 | 理由 |
|---|---|---|
| **CLI のテストの直前にコンテナごと作り直す** | **採用** | どのサービスでも同じ方法で確実に空になる |
| run の間は残す | 不採用 | 上の具体例のように、AI が試した途中の状態で合否が変わる（D26 に合わない） |
| SQL などで中身だけを消す | 不採用 | 速いが、サービスごとに方法が違い、消し残しも起きる |
| データを tmpfs に置いて再起動する | 不採用 | 起動の速さはほとんど変わらず、データの分だけメモリを使う。データの場所の指定も要る |

## コンテナの作り

| 項目 | 内容 |
|---|---|
| 作り方 | 今と同じく docker コマンドで直接作る。compose は使わない |
| 名前 | `snpa-svc-<run の識別子>-<サービス名>`。ネットワークの中では `<サービス名>` |
| 権限 | `--cap-drop ALL` に `CHOWN`、`SETUID`、`SETGID`、`DAC_OVERRIDE`、`FOWNER` だけを足す。`no-new-privileges` も付ける |
| データ | イメージが宣言した場所の匿名 volume。コンテナと一緒に `docker rm -v` で消す |
| マウント | 無し。clone も共通キャッシュも見えない |

- 公式のイメージは、root で起動してデータの所有者を直し、専用のユーザーに切り替える。権限をすべて外すと起動しない。`--user` を指定すれば権限なしでも動くが、イメージごとにユーザー名を書くことになるので採らない
- compose を使わないのは、ポートの公開、ホストのマウント、特権などを書けてしまい、それを断る検査が要るため。片付けの仕組みも 2 つになる

## 失敗したとき

| 場面 | 扱い |
|---|---|
| イメージを取得できない、30 分たっても取得が終わらない | `DOCKER_FAILED`（再試行する。今と同じ） |
| `ready` の前にコンテナが止まった、120 秒たっても `ready` が成功しない | `SERVICE_FAILED`（再試行する）。サービス名、終了コード（時間切れなら `ready` の出力）、ログの末尾を付ける。ほかのサービスの起動は待たない |
| CLI のテストの間に落ちた | テストの合否によらず `SERVICE_FAILED`。テストの失敗として扱うと、AI に無関係な修正をさせてしまう |
| Claude の作業中に落ちた | 止めない。次の CLI のテストの前に作り直す |

`ready` の書き間違いのように、やり直しても直らない失敗も再試行される。見分けられないためで、回数はオーケストレーターの上限で止まる（`SETUP_FAILED` と同じ）。

## 片付け
サービスのコンテナにも run のラベル（`snpa.run`）を付ける。成功、失敗、中断、強制終了後の次の起動、`snpa clean` のどれでも、今の「run のコンテナをすべて消す」処理の対象になる。
`docker rm -f` に `-v` を付けて、匿名 volume も消す。付けないと残り続ける。サービスのイメージは消さない。

## 不利な点と残るリスク
- MySQL では、CLI のテスト 1 回ごとに 7〜8 秒延びる。問題になったら、サービスごとに初期化の方法を選べるようにすることを検討する
- 接続先が `localhost` に固定されたテストは動かない。環境変数などで変えられる必要がある
- サービスから外に直接は出られないが、中継と出口のコンテナには届く。悪意のあるイメージなら、`allowHosts` の宛先への通信や、Claude の利用枠の使用ができる。スタックの `image` と同じく、**信用できるイメージだけを使う**
- 並行する run の数だけメモリを使う
- 起動時の引数、設定ファイル、サービスどうしの起動順は指定できない。必要なら、自分でビルドしたイメージを使う

## 確かめたこと（2026-12-27、Docker 29.5.2、macOS）
実装前に、上の「コンテナの作り」と同じネットワークと権限で、docker コマンドを直接使って試した。

| | 起動完了まで | メモリ |
|---|---|---|
| `postgres:16-alpine` | 約 1.4 秒 | 約 66 MB |
| `mysql:8.4` | 約 7〜8 秒 | 約 630 MB |
| `redis:7-alpine` | 1 秒未満 | 約 10 MB |

| 内容 | 結果 |
|---|---|
| 作業用コンテナ相当から、名前での接続 | 3 つとも、つながる |
| サービス（Redis で確認）から、外の IP アドレスと外部の名前 | 届かない |
| `--cap-drop ALL` だけ | 3 つとも起動しない |
| `CHOWN`、`SETUID`、`SETGID` だけ | PostgreSQL と Redis は起動し、MySQL は起動しない |
| 作り直した後の、同じ名前での接続（PostgreSQL） | つながり、前のデータは無い |
| サービスを強制終了した後の接続（PostgreSQL） | 名前解決の失敗（`EAI_AGAIN`）になる。終了コード 137 で、落ちたことを見分けられる |

実装後は、次の自動テストで確かめている。どちらも CI（Linux）でも動く。

| テスト | 内容 |
|---|---|
| `packages/sandbox/test/services.test.ts`（`pnpm test`） | Redis と偽の Claude で、起動、作り直し、失敗、中断、片付け、並行する run |
| `packages/sandbox/test/stacks/services.test.ts`（`pnpm test:stacks`） | MySQL、PostgreSQL、Redis の本物のイメージが、上の権限で起動し、作り直すと空に戻ること |

## 本物の Claude での確認
2026-12-28 に、試験用リポジトリ（非公開）で `snpa run --spec` を 1 回通した（macOS、`claude-sonnet-5-6`）。題材は、PostgreSQL を使う小さな Node.js のサンプルに、新しいテーブルと、それを読み書きする関数を 2 つ足すこと。スタックは `node-npm` を継承し、`test` を `npm run db:migrate && npm test` にした。

- 1 ループで承認され、Draft PR ができた。87 秒、API 料金に換算して約 $0.30
- Claude は、テーブルを作るマイグレーションを足した。既存のものは変えていない
- 「DB は空から始まる」ことを確かめる既存のテストが、作り直した後の CLI のテストで通った
- サービスの起動は 1 回 1.2〜1.9 秒で、全部で 3 回（最初の起動と、作り直しが 2 回）
- 終わった後に、コンテナとネットワークは残らなかった

Claude が作業中に自分で DB につないだかは、記録に残らないので確かめていない（偽の Claude では、つながることを確認済み）。MySQL と、オーケストレーターからの run は、本物の Claude では未確認。
