blocked by #214

### 背景
Prisma を使うリポジトリでは、同梱の `node-npm` に、エンジンの取得先、DB、マイグレーションを足す必要がある。何を足せばよいかが分かりにくいので、写して使えるサンプルを置く。置き場所と CI での確かめ方は #214 で作る。

### 置くもの
`examples/stacks/nestjs-prisma/` と `examples/stacks/nextjs-prisma/`。それぞれ `stack.yaml` と `conventions.md`。イメージは `node-npm` の `node:22-bookworm` のままで、Dockerfile は要らない。

```yaml
# nestjs-prisma/stack.yaml
extends: node-npm
# スキーマの変更を反映するため、generate は setup ではなく test に書く（setup はロックファイルが同じなら省かれる）
test: npx prisma generate && npx prisma migrate deploy && npm test && npm run test:e2e
allowHosts: # 継承元のリストは置き換わるので、npm の宛先も書く
  - registry.npmjs.org
  - binaries.prisma.sh # Prisma のエンジン
env:
  DATABASE_URL: postgresql://test:test@db:5432/test
  CHECKPOINT_DISABLE: "1" # Prisma の更新の確認と利用統計を止める
services:
  db:
    image: postgres:16-alpine
    env: { POSTGRES_USER: test, POSTGRES_PASSWORD: test, POSTGRES_DB: test }
    ready: pg_isready -h 127.0.0.1 -U test
conventions: conventions.md
```

`nextjs-prisma` の違い:
- `test` は `npx prisma generate && npx prisma migrate deploy && npm test`
- `env` に `NEXT_TELEMETRY_DISABLED: "1"` を足す
- `next/font/google` を使うリポジトリを `next build` するときは、`fonts.googleapis.com` と `fonts.gstatic.com` が要ることを、コメントで書く

`conventions.md` には、`node-npm` の規約に加えて次を書く。
- スキーマを変えたら、`npx prisma migrate dev --name <名前>` でマイグレーションも作る。適用済みの既存のものは書き換えない
- 生成された Prisma クライアントは、リポジトリで管理していなければコミットしない
- DB は CLI のテストのたびに空に戻る。`prisma migrate reset` は使わない

### 通信先
| 宛先 | 扱い | 根拠 |
|---|---|---|
| `binaries.prisma.sh` | 許可する | 実案件の run（Prisma 6.19.3）で、断られると `prisma generate` が失敗した |
| `checkpoint.prisma.io` | 許可しない。環境変数で止める | 同じ案件で、断られても `generate` は成功した |
| `telemetry.nextjs.org` | 許可しない。環境変数で止める | 断られても run は最後まで進んだ |

### 前提（文書に書く）
- Prisma 7。`prisma.config.ts` の `datasource.url` と、クライアントに渡すアダプターが、どちらも `DATABASE_URL` を読む
- Prisma 6 では、設定の書き方は違うが、`allowHosts` と `test` は応用できる見込み。Prisma 8 はコマンドが違うので、このサンプルは使えない
- `package.json` の `scripts` に `test` と `lint` がある。NestJS では `test:e2e` もある。`create-next-app` は `test` を作らないので、自分で足す
- pnpm なら `extends: node-pnpm` に替え、`test` も `pnpm` のコマンドにする

### 守ること
- `stacks/` には置かない。`packages/*/src` は変えない
- `PRISMA_USER_CONSENT_FOR_DANGEROUS_AI_ACTION` を設定しない（AI による破壊的な操作を Prisma が止める仕組みを、外さない）

### 完了の条件
- [ ] `pnpm test:stacks` で、2 つのサンプルの `stack.yaml` をそのまま使い、小さなアプリ（テーブル 1 つ、マイグレーション、それを読み書きするテスト）の `setup`、テスト、lint、依存の追加が、本物の PostgreSQL と制限付きの通信で通る
- [ ] そのとき、断られた通信が 1 件も無い（環境変数で統計の送信が止まることの確認を兼ねる）
- [ ] 検証用のアプリの Prisma は 7 に固定し、ロックファイルを置く
- [ ] 同梱のスタックと #214 のサンプルのテストが、そのまま通る
- [ ] `docs/services.md` と `docs/egress.md` から案内し、前提と、上の通信先の表を書く

### マージの前後に人が確かめること
- 本物の Claude で、テーブルを 1 つ足す指示書の run を、どちらかのサンプルで 1 回動かす。利用枠を使うので、先に承認を得る

### 確かめたこと、確かめていないこと
- 確かめた: 上の表の実案件での結果。Prisma 7.10.1 の配布物に、`binaries.prisma.sh` と `CHECKPOINT_DISABLE` があること（2026-12-30）
- 確かめていない: Prisma 7 とこの `stack.yaml` で実際に動くこと。環境変数で通信が止まること。Google Fonts を使うビルド

### 対象外
- Prisma 8 用のサンプル
- MySQL など、PostgreSQL 以外の DB
