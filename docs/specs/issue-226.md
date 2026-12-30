関連: #206、#193

## 背景
`snpa start --all` は、`GITHUB_TOKEN` と Claude の認証情報（`CLAUDE_CODE_OAUTH_TOKEN` / `ANTHROPIC_API_KEY`）を、全プロジェクトで共有する。そのため、次のことができない。

- 組織やリポジトリごとに、権限を絞った GitHub のトークンを使い分ける
- 案件ごとに、Claude の契約や課金先を分ける

## 動作
プロジェクトの `config.yaml` に、認証情報の入った**環境変数の名前**を書く。値は書かない。

```yaml
auth:
  githubTokenEnv: GITHUB_TOKEN_ORDER_API
  anthropicApiKeyEnv: ANTHROPIC_API_KEY_ORDER_API   # サブスクリプションなら claudeOauthTokenEnv
```

```bash
export GITHUB_TOKEN_ORDER_API=...
export ANTHROPIC_API_KEY_ORDER_API=...
snpa start --all
```

```mermaid
flowchart LR
  E["起動した環境<br/>GITHUB_TOKEN<br/>GITHUB_TOKEN_ORDER_API"] --> R{auth の指定}
  R -- ある --> A["order-api<br/>GITHUB_TOKEN = 専用の値"]
  R -- 無い --> B["user-api<br/>GITHUB_TOKEN = 共通の値"]
```

| 設定 | 使う認証情報 |
|---|---|
| `auth` が無い | 今までと同じ |
| `githubTokenEnv` だけ | GitHub は専用、Claude は共通 |
| `claudeOauthTokenEnv` か `anthropicApiKeyEnv` | Claude は指定したものだけ。共通の 2 つは、どちらも渡さない |
| Claude の 2 つを両方書いた | 設定の誤り |

- 1 件の `snpa start` でも同じ設定が効く
- 指定した環境変数が無いか空なら、プロジェクト名、項目、変数名を示して止める。**共通の認証情報には戻さない**。`--all` では、ほかの誤りとまとめて示して 1 つも起動しない（終了コード 2）。`--check` では、そのプロジェクトの点検の NG にする
- 全プロジェクトが `githubTokenEnv` を書いていれば、共通の `GITHUB_TOKEN` は無くてもよい
- `snpa status --all` は認証情報を使わないので、環境変数が無くても動く
- `repo.apiBase` が違うプロジェクトをまとめて動かせないのは、今のまま

## 守ること
- 環境変数の名前は、大文字、数字、`_` だけを認める（先頭は数字以外）。`auth` の知らない項目も誤りにする。誤って値を書いたときに備え、形の誤りの文に、書かれた文字列を出さない
- 値を、ログ、記録、`request.json`、エラーの文に出さない
- 子プロセスには、そのプロジェクトの値を今と同じ名前（`GITHUB_TOKEN` など）で渡す。どれかのプロジェクトの `auth` に書かれた名前の変数は、取り除いてから渡す。別のプロジェクトの認証情報が見えず、`snpa propose` が取り除けない名前でトークンが残ることもない
- 契約（`request.json`）と `packages/sandbox` は変えない

## 作り方
- `packages/orchestrator/src/orchestrator/config.ts` に `auth` を足す
- プロジェクトの環境変数を作る関数を 1 つ置き、`process.env` は書き換えない。次のすべてで、その結果を使う
  - `GitHubTracker` のトークン
  - `ProcessRunner` の `run` と `clean`、`CommandProposer`
  - `GitOps`。credential helper が `gh` だと、git の認証にも `GITHUB_TOKEN` が使われるので、clone と push で食い違わせない
  - `--check` の GitHub、git、`doctor`、`proposer` の点検
- rate limit の待ちは、同じトークンのプロジェクトの間だけで共有する。今は全体で 1 つなので、分けないと、別のトークンのプロジェクトまで止まる
- `--check` の文は、`GITHUB_TOKEN` に固定せず、実際に使う変数名を示す

## 完了の条件
- [ ] 2 つのプロジェクトの GitHub への要求と、sandbox に渡る環境変数が、それぞれの設定どおりになるテストがある。`auth` の無いプロジェクトは共通の値を使う
- [ ] 共通の `CLAUDE_CODE_OAUTH_TOKEN` があっても、`anthropicApiKeyEnv` のプロジェクトには API キーだけが渡るテストがある
- [ ] ほかのプロジェクトの認証情報が、sandbox、`clean`、proposer、git に渡らないテストがある
- [ ] 環境変数が無い・空、名前の形の誤り、Claude の 2 つの併記、知らない項目のテストがある。値も、誤って書いたトークンも表示しない
- [ ] 片方のトークンが rate limit に達しても、別のトークンのプロジェクトは続き、同じトークンなら待つテストがある
- [ ] `--check` が、プロジェクトごとの認証情報で点検するテストがある
- [ ] `auth` を書かない既存のテストが、そのまま通る
- [ ] `packages/cli/README.md`、`docs/orchestrator.md`、`docs/container.md`「Claude の認証」、`config.example.yaml` を直し、`docs/decisions/` に決定を足す（D206 の「トークンは全体で 1 つ」を改める）
- [ ] `packages/cli/package.json` の `version` が公開済みなら上げる

## 対象外
- 認証情報を取得するコマンドの指定、`.env` の読み込み
- `repo.apiBase` の混在
- clone と push の認証の設定（今と同じく、ホストの git の認証を使う）
- Copilot の認証（`COPILOT_GITHUB_TOKEN`）


## 確定事項（Issue #226 / 承認: kaz）

### gh-token-precedence: `githubTokenEnv` を指定したプロジェクトの子プロセス（sandbox、`clean`、proposer、git、`--check`）で、起動した環境にある `GH_TOKEN` / `GH_ENTERPRISE_TOKEN` / `GITHUB_ENTERPRISE_TOKEN` はどう扱いますか。取り除きますか、専用の値に置き換えますか、そのまま渡しますか。

`githubTokenEnv` を指定したプロジェクトの子プロセス（sandbox の `run` と `clean`、proposer、git、`--check` の点検）には、起動した環境の `GH_TOKEN`、`GH_ENTERPRISE_TOKEN`、`GITHUB_ENTERPRISE_TOKEN` を渡さない。専用の値は `GITHUB_TOKEN` だけに入れて渡す。

- `githubTokenEnv` の無いプロジェクトでは、この 3 つの変数の扱いは今のままとする。ただし、どれかのプロジェクトの `auth` に書かれた名前であれば、ほかの名前と同じく取り除く。
- GHES で git の credential helper に `gh` を使う場合、`GITHUB_TOKEN` は git の認証に使われないことがある。その場合は、ホスト側で git の認証を設定しておく必要があることを `docs/orchestrator.md` に書く。
- 起動した環境に 3 つの変数があっても、`githubTokenEnv` を指定したプロジェクトの子プロセスには渡らないことをテストする。

### doctor-message-var-name: `--check` の中の `sandbox.cli` の doctor の出力は、専用の変数を使っていても `GITHUB_TOKEN` などの固定の名前で表示されます。「実際に使う変数名を示す」は、オーケストレーター自身の点検の文だけでよいですか。それとも doctor の出力にも、元の変数名が分かる表示が必要ですか。

`--check` で実際の変数名を示すのは、オーケストレーターが自分で出す文とする。`doctor` の出力は書き換えず、子プロセス内の名前（`GITHUB_TOKEN` など）のまま表示する。

`auth` を指定したプロジェクトで `sandbox.cli` の点検が NG になり、`doctor` の出力を表示するときは、変数名の対応をオーケストレーターが書き添える。

- 指定した項目ごとに 1 行とし、「`ANTHROPIC_API_KEY` には `ANTHROPIC_API_KEY_ORDER_API` の値を渡しています」の形にする。
- 示すのは変数名だけで、値は出さない。
- `auth` の無いプロジェクトでは書き添えず、表示は今のままとする。
- 対応の行が、`auth` を指定したプロジェクトでは出て、指定の無いプロジェクトでは出ないことをテストする。
