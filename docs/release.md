# npm への公開

`snpa` コマンドを、npm に `@snpa/cli` として公開する手順。パッケージ名を `snpa` にしないのは、2026-12-28 の公開で、既存の名前（`pnpm`、`npm` など）に似すぎていると npm に断られたため。公開は人が決めて行う。
版ごとの変更は [GitHub の Release](https://github.com/kaz29/snpa/releases) に残し、この文書には書かない。
npm 側の仕様は、2026-12-28 に npm の文書（[Trusted publishing](https://docs.npmjs.com/trusted-publishers)、[npm trust](https://docs.npmjs.com/cli/v11/commands/npm-trust)）と npm 11.21.3 のソースで確認した。

## 流れ

```mermaid
flowchart LR
  T["Release を作る<br>（タグ vX.Y.Z が付く）"] --> C["test: CI と同じテスト"]
  T --> P["pack: 版を照合し、tgz を作って<br>入れて動かす"]
  P -->|"tgz（artifact）"| A{"environment: npm<br>人の承認"}
  C --> A
  A --> N["publish: その tgz を npm publish"]
```

[release.yml](../.github/workflows/release.yml) が行う。

- **公開するのは、テストした tgz そのもの**。`publish` では作り直さない
- **公開の権限（`id-token: write`）は `publish` だけが持つ**。この job は checkout も `pnpm install` もしないので、依存パッケージのコードは権限に触れられない
- npm の長期トークンは置かない。GitHub が発行する短命のトークンを、npm が受け取って確かめる（Trusted Publishing）

## 公開の手順
1. main の `packages/cli/package.json` の `version` が、公開したい版になっているのを確かめる。違えば、直す PR をマージする
2. GitHub の [Release の作成画面](https://github.com/kaz29/snpa/releases/new)で、main に新しいタグ `vX.Y.Z` を付け、「Generate release notes」で本文を作って公開する
3. Actions の Release で、テストが通ったのを見て `npm` environment を承認する
4. `npm view @snpa/cli version` で、公開された版を確かめる

- 本文は、前の版からの PR の題名を並べたもの。PR の題名は、使う人が読んで分かるように書く。使い方が変わるときは、本文に書き足す
- タグと `version` が違うと、`pack` で失敗する。Release とタグを消し、正しい版で作り直す
- 公開した版は上書きできない。問題があれば、`version` を上げて公開し直し、古い版には `npm deprecate` を付ける
- `X.Y.Z-beta.1` のような試験版は、今の workflow では公開できない（npm が `--tag` の指定を求めて断る）

## 版の上げ忘れを防ぐ
配布物を変える PR で `version` が公開済みの版（最新のタグ `vX.Y.Z`）より新しくなければ、[version.yml](../.github/workflows/version.yml) が PR を失敗にする。公開後の最初の PR で一度上げれば、次の公開までの PR はそのまま通る。

- 配布物とみなすのは、`packages/*/src`、`stacks/`、`build.ts`、`.claude/skills/snpa-watch/` と、`packages/cli/package.json` の `version`・`scripts`・`devDependencies` 以外の項目。README やテスト、`docs/` だけの変更では止めない
- **あえて上げないなら、PR に `skip-version` ラベルを付ける**。ラベルを付け外しすると、判定もやり直す
- patch、minor のどちらを上げるべきかは判定しない。上げた後に `feat:` の変更が入ったら、人が見直す
- 手元では `node packages/cli/scripts/check-version.ts "$(git merge-base origin/main HEAD)"` で確かめられる（コミット済みの変更だけを見る）。Node.js 22.18 以上と、取得済みのタグが要る
- 失敗した PR をマージできなくするには、Settings → Rules の「main の保護」で、必須のチェックに「版の上げ忘れ」を足す

## 初回の公開
設定をやり直すときや、別のパッケージを足すときのために残す。ふだんの公開では読まなくてよい。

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
   tar tzf /tmp/snpa-release/snpa-cli-0.1.0.tgz
   npm login
   npm publish /tmp/snpa-release/snpa-cli-0.1.0.tgz --access public
   ```
3. `npm view @snpa/cli version` が `0.1.0` になるのを待つ。新しいパッケージでは、先に仮の版 `0.0.0-stage` だけが公開され、本当の版は [stage](https://docs.npmjs.com/staged-publishing)（承認を待つ場所）に入ることがある。2026-12-28 は、仮の版の約 2 分半後に 0.1.0 が公開された
   - 変わらなければ、`npx npm@11 stage list @snpa/cli` か、npm のサイトの Staged Packages で確かめ、残っていれば承認する。stage にある版は `npm publish` をやり直しても公開できない
   - この間に `npm view` などを実行したマシンでは、キャッシュのせいで、公開後も `npm install` で仮の版が入ることがある（`snpa` コマンドが無い）。`@snpa/cli@0.1.0` と版を指定して入れ直す

### 3. Trusted Publisher を登録する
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

### 4. トークンでの公開を止める
workflow からの公開が 1 回成功したら、同じ Settings の Publishing access を「Require two-factor authentication and disallow tokens」にする。盗まれたトークンでは公開できなくなる。Trusted Publishing はそのまま使える。
