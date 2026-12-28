# npm への公開

`snpa` を npm に公開する手順。公開は人が決めて行う。まだ一度も公開していない（#106）。
npm 側の仕様は、2026-12-28 に npm の文書（[Trusted publishing](https://docs.npmjs.com/trusted-publishers)、[npm trust](https://docs.npmjs.com/cli/v11/commands/npm-trust)）と npm 11.21.3 のソースで確認した。

## 流れ

```mermaid
flowchart LR
  T["タグ v0.2.0 を push"] --> C["test: CI と同じテスト"]
  T --> P["pack: 版を照合し、tgz を作って<br>入れて動かす"]
  P -->|"tgz（artifact）"| A{"environment: npm<br>人の承認"}
  C --> A
  A --> N["publish: その tgz を npm publish"]
```

[release.yml](../.github/workflows/release.yml) が行う。

- **公開するのは、テストした tgz そのもの**。`publish` では作り直さない
- **公開の権限（`id-token: write`）は `publish` だけが持つ**。この job は checkout も `pnpm install` もしないので、依存パッケージのコードは権限に触れられない
- npm の長期トークンは置かない。GitHub が発行する短命のトークンを、npm が受け取って確かめる（Trusted Publishing）

## 2 回目からの公開
1. `packages/cli/package.json` の `version` を上げる PR を main にマージする
2. main のそのコミットにタグを付けて push する

   ```bash
   git switch main && git pull
   git tag v0.2.0 && git push origin v0.2.0
   ```
3. Actions の Release で、テストが通ったのを見て `npm` environment を承認する
4. `npm view snpa version` で、公開された版を確かめる

- タグと `version` が違うと、`pack` で失敗する。タグを消し、正しい版で付け直す
- 公開した版は上書きできない。問題があれば、`version` を上げて公開し直し、古い版には `npm deprecate` を付ける
- `0.2.0-beta.1` のような試験版は、今の workflow では公開できない（npm が `--tag` の指定を求めて断る）

## 初回の公開
Trusted Publisher は、npm に既にあるパッケージにしか登録できない。初回だけは、workflow が作った tgz を手元から公開する。

### 1. GitHub の準備
- リポジトリを公開する。非公開のままだと、provenance（どのコミットから作ったかの証明）が付かない
- リポジトリを公開した後、最初のタグを push する前に、Settings → Environments で `npm` を作る。**作らずに workflow が動くと、保護の無い `npm` が自動で作られ、承認なしで公開まで進む**
  - Required reviewers: 自分を入れる。Prevent self-review はオフのままにする（オンだと、自分で push したタグを自分で承認できない）
  - Deployment branches and tags: Selected branches and tags にし、タグ `v*` だけを許可する
  - Allow administrators to bypass configured protection rules: オフにする（管理者も承認を飛ばせなくなる）
- Settings → Rules で、タグ `v*` を作れる人を絞る

### 2. 手元から公開する
1. 版（最初は `0.1.0`）のタグを push する。`test` と `pack` が通ったら、**`npm` environment は承認せずに却下する**（この run は失敗の表示で残る）
2. その run の artifact を取り、中身を見てから公開する。npm のアカウントは 2 要素認証を有効にしておく

   ```bash
   gh run download <run の ID> --name package --dir /tmp/snpa-release
   tar tzf /tmp/snpa-release/snpa-0.1.0.tgz
   npm login
   npm publish /tmp/snpa-release/snpa-0.1.0.tgz --access public
   ```
3. 似た名前があるなどの理由で `snpa` が断られたら、`@snpa/cli` に変える。`packages/cli/package.json` の `name` のほか、`snpa` をパッケージ名として使っている `pnpm --filter snpa`、`with-package.ts` の `node_modules/snpa`、`npm install -g snpa` の説明も直し、1 からやり直す。コマンド名は `snpa` のまま

### 3. 別のマシンで確かめる
clone していないマシンで、次が動くことを見て #106 を閉じる。

```bash
npm install -g snpa
snpa doctor
snpa run --spec <指示書> --stack <スタック>
snpa start --check config.json
```

### 4. Trusted Publisher を登録する
**登録から 2 日以内に 1 回公開に成功しないと失効する**ので、次の版を出す直前に行う。失効したら、消して登録し直す。

npm のパッケージの Settings → Trusted publishing で、GitHub Actions を選んで入れる。大文字と小文字は区別され、書き間違いは公開するときまで分からない。

| 項目 | 値 |
|---|---|
| Organization or user | `kaz29` |
| Repository | `snpa` |
| Workflow filename | `release.yml` |
| Environment name | `npm` |
| Allowed actions | `npm publish` を許可する（既定では許可されない） |

`package.json` の `repository.url` も、GitHub のリポジトリと一致している必要がある。リポジトリ名を変えたら両方直す。

### 5. トークンでの公開を止める
workflow からの公開が 1 回成功したら、同じ Settings の Publishing access を「Require two-factor authentication and disallow tokens」にする。盗まれたトークンでは公開できなくなる。Trusted Publishing はそのまま使える。

## まだ確かめていないこと
`release.yml` は、公開するまで通しでは動かせない。`publish` の job と environment の承認は、2 回目の公開で初めて確かめることになる。
