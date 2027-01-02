## 概要
`composer-auth-container.test.ts` が、手元で 19 件失敗することがある。偽のサーバーの証明書は期限が 2 日で、イメージを作るときに生成する。Docker のビルドキャッシュが 2 日より長く残ると、期限切れの証明書が使い回される。

```
curl error 60 while downloading https://api.github.com/repos/acme/private:
SSL certificate problem: certificate has expired
```

毎回新しいマシンで作る CI では起きない。`registries-container.test.ts` も同じ作りなので、同じことが起きうる（失敗は未確認）。

## やること
- 2 つのテストの `buildImage()` で、古いキャッシュの証明書を使わないようにする。案: 証明書を作る `RUN` の前に、日付の `ARG` を置く（その日のうちはキャッシュが効く）。その後ろの層も作り直しになるので、時間のかかる取得（corepack、pnpm）は `ARG` より前に置く

## 完了の条件
- 期限切れの証明書がキャッシュに残った状態から流しても、2 つのテストが通る
- 同じ日の 2 回目は、キャッシュが効く
- テストの件数と題名が変わらない

## 補足
2027-01-02 に #251 の確認中に見つけた。`docker build --no-cache` にすると 23 件とも成功した。
