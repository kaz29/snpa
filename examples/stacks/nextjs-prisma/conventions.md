# 規約（Next.js + Prisma）

- 対象リポジトリの既存の書き方、ディレクトリ構成、lint の設定に合わせる。
- 依存パッケージは、指示書で必要とされる場合だけ追加する。追加したら `package-lock.json` も一緒にコミットする。
- テストを通すために、既存のテストを削除したり無効にしたりしない。
- スキーマを変えたら、`npx prisma migrate dev --name <名前>` でマイグレーションも作る。適用済みの既存のマイグレーションは書き換えない。
- 自分が作ったマイグレーションも、一度適用されたら（前の CLI のテストで適用されたものを含む）、編集も削除もしない。直すときは、新しいマイグレーションを足す。
- `prisma migrate dev` が、確認を求められない（non-interactive）というエラーで失敗したら、次の手順で作る。一意制約の追加や列の削除など、データを失いうる変更で起きる。
  1. `npx prisma migrate deploy` で、未適用のマイグレーションを適用する。
  2. `prisma/migrations/<日時>_<名前>/` を作る。日時は `date -u +%Y%m%d%H%M%S` の形で、既存のものより後にする。
  3. `npx prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --script --output <作ったディレクトリ>/migration.sql` で、今の DB との差分の SQL を書き出し、内容を確かめる。
  4. 自分では適用しない。残っている行のせいで失敗することがある。CLI のテストが、空の DB に最初から適用する。
- 生成された Prisma クライアントは、リポジトリで管理していなければコミットしない。
- DB は CLI のテストのたびに空に戻る。`prisma migrate reset` は使わない。
