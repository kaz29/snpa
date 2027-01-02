<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/snpa-logo-dark.svg">
  <img alt="snpa" src="docs/assets/snpa-logo-light.svg" width="280">
</picture>

# snpa

[![npm](https://img.shields.io/npm/v/%40snpa%2Fcli)](https://www.npmjs.com/package/@snpa/cli)

日本語 | [English](README.en.md) | [変更履歴](https://github.com/kaz29/snpa/releases)

**snpa**（スナパ）は、指示書や GitHub Issues をもとに、Docker サンドボックスの中の Claude に実装させ、Draft PR にして人のレビューへ引き渡すツールです。

名前の由来: *sunaba*（砂場 = sandbox）+ *party* / **S**andboxes **N**eed **P**eople, **A**lways

## できること
- **指示書を 1 つ実装させる**（`snpa run`）: Markdown の指示書を渡すと、テスト → 実装 → レビューを繰り返し、Draft PR を作ります
- **GitHub Issues から動かす**（`snpa start`）: 常駐して、`ai:ready` ラベルの付いた issue を並行して進めます

```mermaid
flowchart LR
  I["指示書 / issue"] --> A["仕様を分析"]
  subgraph S["Docker サンドボックス"]
    A --> T["テストを書く"] --> C["実装"] --> R["レビュー"]
    R -- 指摘あり --> T
  end
  R -- 承認 --> P["Draft PR"] --> H["人がレビュー"]
  S -. "不明点" .-> Q["止まって質問"] -. "人が回答" .-> S
```

不明点があれば、勝手に決めずに止まって質問します。人が答えると、続きから動きます。

## 安全の仕組み
- Claude やテストが動くコンテナに、Claude と GitHub の本物の認証情報を渡しません。認証が要る npm レジストリ（[詳しく](docs/registries.md)）や Composer の取得元（[詳しく](docs/decisions/D105-composer-auth.md)）を使う場合だけ、その読み取り専用の認証情報を渡します
- そのコンテナから通信できるのは、Claude の API への中継と、スタック（言語ごとの実行環境の定義）で許可した宛先だけです
- commit、push、PR の作成は、コンテナの外で行います。マージはしません
- 対象リポジトリの CI の定義（`.github` の `workflows` と `actions`）を AI が変えても、元に戻します

すべては防げません。たとえば、許可した宛先を通してコードが外に送られる可能性は残ります（[残るリスク](docs/egress.md#残るリスク)）。

## 必要なもの
- macOS か Linux
- Node.js 22 以上、git、Docker 28 以上
- Claude のサブスクリプションか API キー
- 対象のリポジトリに push できる GitHub アカウント

## 試す
インストールして、認証情報を設定します。

```bash
npm install -g @snpa/cli

# `claude setup-token` で作る。API キーなら ANTHROPIC_API_KEY に設定する
export CLAUDE_CODE_OAUTH_TOKEN=...
# gh を使わないなら、トークンを直接書く
export GITHUB_TOKEN=$(gh auth token)
```

対象リポジトリの clone の中で、前提を点検してから、指示書を渡します。

```bash
snpa doctor --stack node-pnpm
snpa run --spec docs/spec/paging.md --stack node-pnpm
snpa run --issue 12 --stack node-pnpm   # issue の本文を指示書にする
```

- 同梱のスタックは `node-pnpm`、`node-npm`、`php-composer` です。実行するテストや lint のコマンドは `snpa stacks show node-pnpm` で確かめられ、自分のスタックも作れます
- 作業は専用の clone で行うので、手元のファイルは変わりません。始まるのは `origin` の既定のブランチからで、push していないコミットは含まれません
- 指示書は作業ブランチにコミットされ、GitHub に push されます
- Claude のサブスクリプションの利用枠か、API の料金を使います

## もっと詳しく
- [使い方](packages/cli/README.md): GitHub Issues から動かす設定、トークンに必要な権限、質問への回答
- [スタックの定義](docs/cli-spec.md#スタック定義-置き場namestackyaml): 自分のプロジェクトに合わせる方法
- [設計ドキュメント](docs/README.md): 仕組みと、決定の理由

## 開発に参加する
決まりとテストの流し方は [AGENTS.md](AGENTS.md)、残作業は [issue の一覧](https://github.com/kaz29/snpa/issues) にあります。

```bash
pnpm install
pnpm typecheck
pnpm test
node packages/cli/bin/snpa.mjs --help   # ビルドせずに動かす
```

## ライセンス
[MIT](LICENSE)
