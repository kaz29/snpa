# D214: イメージのビルドが要るスタックは、同梱せずサンプルとして置く

## 決定
CakePHP + PostgreSQL 用のスタックは `examples/stacks/` に置き、利用者が写して使う。`stacks/` には入れず、npm の配布物にも含めない。

## 理由
- PHP の版と拡張は案件ごとに違うので、イメージは利用者がビルドする
- 同梱すると、イメージをビルドしていない利用者の `stacks list` や `doctor` にも、動かない定義が出る

## 確かめ方
`pnpm test:stacks` が、サンプルの `Dockerfile` をビルドし、`stack.yaml` を書き換えずに小さなアプリで動かす。アプリの `composer.lock` はコミットする。依存を更新するときは、アプリのディレクトリで次を実行して作り直す。

```bash
docker run --rm -v "$PWD":/app -w /app my-cakephp:8.4 composer update --no-install --no-scripts
```
