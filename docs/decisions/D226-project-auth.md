# D226: GitHub と Claude の認証情報は、プロジェクトの設定で上書きできる

## 決定
- 設定の `auth` に、値の入った**環境変数の名前**を書く。値は書かない。指定の無い項目は、共通の値を使う
- 指定した環境変数が無いか空なら止める。共通の値には戻さない
- 子プロセスには、プロジェクトの値をいつもの名前で渡し、`auth` に書かれた名前の変数は取り除く。契約と sandbox は変えない
- `githubTokenEnv` を指定したプロジェクトには、`GH_TOKEN`、`GH_ENTERPRISE_TOKEN`、`GITHUB_ENTERPRISE_TOKEN` も渡さない
- Claude の項目を指定したプロジェクトには、`ANTHROPIC_AUTH_TOKEN` と、提供元を切り替える `CLAUDE_CODE_USE_BEDROCK` などの変数も渡さない
- 取り除いた認証情報と同じ値の変数は、別の名前でも渡さず、起動時と `--check` で名前を示す。sandbox は、受け取った認証情報としか値を比べられないため
- `COPILOT_GITHUB_TOKEN` は、取り除いた認証情報と同じ値でも残す。Copilot の proposer の認証に要るため。ほかの別名を残す理由にはしない
- rate limit の待ちは、同じトークンのプロジェクトの間だけで共有する。D206 の「トークンは全体で 1 つ」を改める

## 理由
- 組織やリポジトリごとに権限を絞ったトークンを使い分け、案件ごとに Claude の契約や課金先を分けたい
- 共通の値に戻すと、意図しない権限や課金先で動いても気づけない
- `gh` は `GH_TOKEN` を `GITHUB_TOKEN` より優先するので、残すと専用のトークンを指定しても別の認証で動く
- `claude` は、提供元の切り替えと `ANTHROPIC_AUTH_TOKEN` を、API キーや OAuth のトークンより優先する（[公式の文書](https://code.claude.com/docs/en/authentication)）。残すと、proposer が別のアカウントで動く

## 選ばなかった案
- **設定に値を書く**: 認証情報がファイルに残る
- **認証情報を取得するコマンドや `.env` の指定**: 今回は扱わない

## 残ること
- `repo.apiBase` が違うプロジェクトは、まとめて動かせないまま
- 取り除いた認証情報の別名を git の credential helper が読んでいると、clone と push が失敗する。push は sandbox も行うので、git にだけ残すには契約を変えることになる。隔離を優先し、警告で知らせる
- clone と push はホストの git の認証を使う。GHES で credential helper に `gh` を使う場合は、`GITHUB_TOKEN` が使われないことがある（未確認）
- 1 件の `snpa start` では、同じシェルにある別のプロジェクト用の変数が、子プロセスから見える。取り除くには、無関係な設定まで読むことになる
- `ANTHROPIC_BASE_URL` と `ANTHROPIC_CUSTOM_HEADERS` は、プロキシを通すのに要ることがあるので残す。専用の認証情報と組み合わせた動作は未確認

## 関連
- 実装: `packages/orchestrator/src/orchestrator/auth.ts`、`start.ts`、`check.ts`
- 指示書: [docs/specs/issue-226.md](../specs/issue-226.md)
