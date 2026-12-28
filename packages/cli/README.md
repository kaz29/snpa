# snpa

GitHub Issues を起点に、Docker サンドボックスの中の Claude に実装させ、人のレビューへ引き渡す CLI とオーケストレーター。

- `snpa run`: 指示書を 1 つ渡すと、テスト → 実装 → レビューを繰り返し、Draft PR を作る
- `snpa start`: 常駐し、`ai:ready` ラベルの付いた issue ごとに `snpa run` を動かす。質問や失敗で止まったら、人の回答を待つ

## 必要なもの
- macOS か Linux、Node.js 22 以上、git、Docker
- Claude の認証: 環境変数 `CLAUDE_CODE_OAUTH_TOKEN`（`claude setup-token` で作る）か `ANTHROPIC_API_KEY`
- GitHub の認証: 環境変数 `GITHUB_TOKEN`。clone と push には、手元の git の認証を使う

## インストール
```bash
npm install -g @snpa/cli
snpa doctor          # Docker や認証などの前提を点検する
```

## 指示書を 1 つ実装させる
対象リポジトリの clone の中で実行する。作業は専用の clone で行うので、手元のファイルは変わらない。

```bash
snpa stacks list     # 使えるスタック（言語やパッケージマネージャーごとの実行環境）
snpa run --spec docs/spec/paging.md --stack node-pnpm
```

もう一度実行すると、続きから動く。質問で止まったときは、指示書を直して実行し直す。

## GitHub Issues から動かす
`config.json` を作る。

```json
{
  "repo": { "owner": "your-org", "name": "your-repo", "cloneUrl": "https://github.com/your-org/your-repo.git", "baseBranch": "main" },
  "runsRoot": "./runs",
  "proposer": { "command": ["snpa", "propose", "claude"] },
  "defaultStack": "node-pnpm"
}
```

```bash
snpa start --check config.json   # 起動せずに、設定と前提を点検する
snpa start config.json
```

issue の本文に `spec: <指示書のパス>` の行を書き、`ai:ready` ラベルを付けると着手する。止まった run には `snpa reply ./runs` で回答する。

常駐させるときは、`snpa doctor` が示す `node` と CLI の絶対パスで起動する（Volta などの shim を挟むと、終了の合図が届かない）。更新は、止めてから行う。

## 詳しい説明
[設計ドキュメント](https://github.com/kaz29/snpa/tree/main/docs)（スタックの定義、設定項目、トークンに必要な権限など）

## ライセンス
MIT
