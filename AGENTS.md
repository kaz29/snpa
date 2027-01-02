# snpa 開発ガイド

AI エージェントと人が、このリポジトリを変更するときに読むもの。`CLAUDE.md` はこのファイルへの symlink なので、直すのはこのファイルだけ。200 行以内に保つ。

snpa は、GitHub Issues を起点に、Docker サンドボックスの中の Claude に実装させ、Draft PR を人に渡す CLI とオーケストレーター。使い方は [packages/cli/README.md](packages/cli/README.md)、設計は [docs/README.md](docs/README.md)。

## 構成

| 場所 | 役割 |
|---|---|
| `packages/common` | 契約のスキーマ（zod）と、記録の読み書き。sandbox と orchestrator が共有する |
| `packages/sandbox` | 1 つの指示書を、テスト → 実装 → レビューのループで実装する CLI。コンテナ、認証の中継、通信の制限、push、PR |
| `packages/orchestrator` | issue をポーリングして sandbox を起動し、停止と回答、再試行を扱う |
| `packages/cli` | 上の 2 つを 1 つの `snpa` コマンドに束ね、npm に `@snpa/cli` として配る |
| `stacks/` | 同梱のスタック（言語ごとの実行環境の定義） |
| `docs/` | 設計書。決定と理由は [docs/decisions/](docs/decisions/) と [docs/decisions.md](docs/decisions.md)（D1〜D55）、残作業は [issue の一覧](https://github.com/kaz29/snpa/issues)。`docs/specs/` は、snpa に実装させるときの指示書 |

- **orchestrator と sandbox は、互いのコードを import しない**。つながりは `request.json`、`status.json`、`events.jsonl`、終了コードだけ（[docs/contract.md](docs/contract.md)）。共有するものは `packages/common` に置く
- Node.js 22 以上、TypeScript、pnpm。Python は使わない
- 開発中はビルドせず、`tsx` で TS を直接動かす。ビルドするのは npm に配るものだけ

## コマンド

```bash
pnpm install
pnpm typecheck
pnpm test                # 全パッケージ。sandbox の一部は Docker を使う（Claude は偽物）
pnpm test:real           # orchestrator の e2e を、本物の sandbox CLI で動かす（Docker が必要。Claude は偽物）
pnpm test:stacks         # 同梱のスタックを、本物のイメージとレジストリで動かす（Docker が必要）
pnpm test:package        # npm に配るものを作り、リポジトリの外に入れて動かす
pnpm test:real:package   # test:real を、入れた配布物で動かす（Docker が必要）
pnpm gen:jsonschema      # JSON Schema を作り直す
node packages/cli/bin/snpa.mjs --help   # snpa をビルドせずに動かす
```

1 つのテストだけを流すときは、そのパッケージのディレクトリで `SNPA_LANG=ja node --import tsx --test --test-name-pattern '<題名の一部>' test/<名前>.test.ts`。

### 変更したら流すもの
テストの全件は CI に任せる。PR ごとにすべてを流し、通らないと `main` にマージできない。手元では次だけを流す。

| 変えたもの | 手元で流すもの |
|---|---|
| コード | `pnpm typecheck` と、変更に関係するテスト |
| 契約（`packages/common/src/schema.ts`） | 上に加えて `pnpm gen:jsonschema`。[docs/contract.md](docs/contract.md) も直す |
| workflow の `uses:`（`.github/workflows`） | `gh actions-lock`（`gh extension install github/gh-actions-lock` で入れる）。`actions.lock` は手で直さない |
| 文書だけ | なし |

CI で落ちたら、落ちたテストだけを手元で流して原因を調べる。

## 守ること

### 安全
このツールは、AI の書いたコードを人のマシンで動かす。次の線は、便利さのために緩めない。変えるなら、先に設計を文書にして人の承認を得る。

- 本物の認証情報を、作業用コンテナ、ログ、記録、エラーの文に入れない。Claude の認証は中継用コンテナだけが持ち、GitHub の認証はホストから出さない（D11、D25）。例外は `registries` の npm レジストリの読み取り専用トークン（[docs/registries.md](docs/registries.md)）と、`composerAuth` の認証情報（[D105](docs/decisions/D105-composer-auth.md)）だけで、作業用コンテナに渡す。ほかの認証情報には広げない
- コンテナには `.git` を読み取り専用で見せ、commit、push、PR の作成はホスト側で行う（D11、D21）
- 作業用コンテナから外へは、`allowHosts`、`registries[].host`、`composerAuth` の宛先だけにつなぐ（D32）
- 対象リポジトリの CI の定義（`.github` の下の `workflows` と `actions`）を AI が変えたら、コミットの前に元に戻す（D29）
- AI、issue、リポジトリから来た文は信用しない。sandbox の出力は `packages/sandbox/src/redact.ts` を通す。止まった理由や質問を端末に出すときは、`packages/common/src/terminal.ts` の `plainText` を通す

### 動作
- 合否は CLI が決める。Claude の自己申告を使わない（D26）
- `runs/` の記録は、途中で落ちても読めるように書く。ログファイルに書くプロセスは 1 つだけ（D13）
- 途中で落ちた run は、再起動や再実行で続きから動けるようにする
- 確かめられないことは、都合のよいほうに決めつけない。取得に失敗したら、何も決めずに次の機会に回す
- 設定の漏れや誤りは、注意書きで済ませず、起動時に理由と直し方を示して止める

### コード
- 周りの書き方に合わせる。コメントは日本語で、コードを読んでも分からない理由だけを短く書く
- 利用者に見える文は日本語で、何が起きたかと、どうすればよいかを書く
- 実行時の依存は増やさない（今は `yaml` と `zod` だけ）

## テスト
- 先にテストを書き、直す前のコードで失敗することを確かめる
- テストで本物の Claude の API と GitHub を呼ばない。偽の sandbox は `packages/orchestrator/scripts/fake-sandbox.ts`、偽の GitHub は `packages/sandbox/test/fake-github.ts` と `packages/orchestrator/test/fakes.ts`
- テストの題名は、日本語で、外から見える動作を書く
- 不安定なテストは、流し直して済ませず、原因を調べる。時間を延ばすだけの直し方は避ける
- 起きることを待つときは、固定の時間ではなく条件で待つ
- Docker が無いと、Docker を使うテストは省かれる。`CI` が設定されていれば、省かずに失敗する。snpa のコンテナの中のように Docker を使えない場所では、`SNPA_TEST_NO_DOCKER=1` で省く。GitHub の CI では設定しない

## 文書
- 日本語で、短く、具体的に書く。込み入った設計には、図（mermaid）と具体例を付ける
- **コードを正とする**。動作を変えたら、同じ PR で文書も直す
- 設計上の決定をしたら、`docs/decisions/D<issue 番号>-<英語の名前>.md` に理由を書く。`docs/decisions.md` の表には行を足さない（D195）
- 確かめたことと、確かめていないことを分けて書く。「未確認」を消すのは、実際に確かめてから
- 版ごとの変更や公開の状況は、文書に書かない。GitHub の Release に任せる
- 残作業は文書に書かず、issue に書く。順番は GitHub の Project で管理する（[D253](docs/decisions/D253-remove-roadmap.md)）

## 進め方
- issue を作るときは、open の issue と見比べて、`blocked by #N` が要るかを確かめる。先の issue が作るものを使う、または同じ箇所を大きく変えるなら、本文に書く（N が閉じるまで snpa は着手しない）。同じファイルを少し触るだけなら付けない。付けた理由、または付けなかった理由を、起票の報告に書く
- `main` に直接コミットしない。ブランチを切り、1 つの PR では 1 つのことだけを変える
- コミットと PR の題名は `feat:` / `fix:` / `docs:` / `test:` などで始め、日本語で書く。本文には、理由と、確かめたこと、確かめていないことを書く
- AI エージェントは、変更とテストの結果を先に報告する。コミット、push、PR の作成、マージは、人の承認を得てから行う
- 本物の Claude を使う確認は利用枠を使うので、目安を示して承認を得てから行う
- 動いている snpa を Claude に見張らせるときは、`/snpa-watch <runsRoot>`（`start --all` なら `/snpa-watch --all`。`.claude/skills/snpa-watch/`）を使う。停止への回答は人が決め、Claude は `snpa reply` で渡すだけにする。この `SKILL.md` は `snpa skill install` で配る原本でもあるので、コマンドは `node packages/cli/bin/snpa.mjs` の形で書く（配布物を作るときに `snpa` に置き換える）
- 配布物（`packages/*/src`、`stacks/` など）を変える PR では、`packages/cli/package.json` の `version` を上げる。次の版に上げてあれば、公開するまでそのままでよい。あえて上げないなら、人が PR に `skip-version` ラベルを付ける
- npm への公開は人が行う（[docs/release.md](docs/release.md)）

## はまりやすい点
- コンテナを使うテストを多く並列に流すと、負荷で時間切れになる。`pnpm test:real` は、ほかの重いテストと同時に流さない
- macOS では、ごくまれに git が `Result too large` で失敗する。コードの問題ではないので、そのファイルだけ流し直す
- snpa が起動する Claude は、対象リポジトリの `CLAUDE.md` や設定を自動では読まない（`--safe-mode`）。snpa に伝えたい決まりは、スタックの `conventions` に書く
- 実行時に読むファイルを足したら、配布物にも入るようにする（`packages/cli/scripts/build.ts`）
