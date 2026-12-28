<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/snpa-logo-dark.svg">
  <img alt="snpa" src="docs/assets/snpa-logo-light.svg" width="280">
</picture>

# snpa

**snpa**（スナパ）は、GitHub Issues を起点に、Docker サンドボックスの中の Claude に実装させ、人のレビューへ引き渡す仕組み。サンドボックスで開発させる CLI（`snpa`）と、複数の sandbox を管理するオーケストレーターの monorepo。

名前の由来: *sunaba*（砂場 = sandbox）+ *party* / **S**andboxes **N**eed **P**eople, **A**lways

```
packages/
  common/        @snpa/common        契約スキーマ（zod）と I/O ヘルパ。sandbox と orchestrator で共有
  orchestrator/  @snpa/orchestrator  ポーリング型オーケストレーター（GitHub Issues → sandbox 起動 → 人の判断）
  sandbox/       @snpa/sandbox       sandbox CLI 本体
  cli/           @snpa/cli           上の 2 つを束ねる snpa コマンド
```

## 方針
- **疎結合**: オーケストレーターと sandbox は CLI 境界のみで繋がる。契約は `request.json`（入力）、`status.json`（現在状態）、`events.jsonl`（追記ログ）、終了コード。
- **common に置くもの**: 契約スキーマ、`readStatus` / `writeStatusAtomic` / `JsonlEventWriter`、JSON Schema 生成、フィクスチャ。sandbox 側もこれを import すれば契約違反を型と実行時検証で検出できる。
- 設計は OpenAI の Symphony を参考にしている（takt は使わない）。

## 開発
決まりと、変更したら流すテストは [AGENTS.md](AGENTS.md)（`CLAUDE.md` は同じファイルへの symlink）。

```bash
pnpm install
pnpm typecheck
pnpm test                 # common（契約・I/O）+ orchestrator（単体・e2e: 実git・実プロセス・偽sandbox）+ sandbox（単体・実際の Docker・偽の Claude）
pnpm test:real            # orchestrator の e2e を、偽 sandbox の代わりに本物の sandbox CLI で動かす（Docker が必要。Claude は偽物）
pnpm test:stacks          # 同梱のスタックと DB などのサービスを、本物のイメージとレジストリで動かす（Docker が必要）
pnpm test:package         # npm に配るものを作り、リポジトリの外に入れて動かす
pnpm test:real:package    # test:real を、入れた配布物で動かす（Docker が必要）
pnpm gen:jsonschema       # packages/common/jsonschema を再生成
node packages/cli/bin/snpa.mjs --help   # snpa コマンドを、ビルドせずに動かす
GITHUB_TOKEN=... node packages/cli/bin/snpa.mjs start packages/orchestrator/config.example.json
```

各パッケージの詳細は `packages/*/README.md` と [docs/](docs/README.md) を参照。

## ドキュメント
使い方は [packages/cli/README.md](packages/cli/README.md)（npm のページと同じもの）。設計書は [docs/](docs/README.md)。未決事項・既知の課題・残作業は [docs/roadmap.md](docs/roadmap.md)。

## ライセンス
[MIT](LICENSE)
