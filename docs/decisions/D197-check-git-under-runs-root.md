# D197: --check の git の点検は、runsRoot の下の一時リポジトリで行う

## 決定
- `cloneUrl` と `push` の点検は、`runsRoot` の下に作る一時リポジトリを `--git-dir` に指定して行う。run の clone と同じ `includeIf "gitdir:..."` の設定が選ばれるようにするため
- `runsRoot` がまだ無いときは、存在するいちばん近い親の下で点検する。`runsRoot` は作らない
- そのとき OK は「注意」にし、NG は NG のまま、`runsRoot` を作ってから `--check` をやり直す旨を添える
- `runsRoot` に書き込めなければ、従来どおり `$TMPDIR` を使う（`runsRoot` は NG）

## 理由
- `includeIf "gitdir:..."` は、git dir の場所で設定を選ぶ。点検を別の場所で行うと、run とは違う認証が選ばれ、run では push できるのに点検が NG になる（またはその逆）ことが起きうる
- `runsRoot` を点検のためだけに作ると、`--check` が何も変えないという約束を破る
- 親の下で点検すると、`runsRoot` の下だけに効く設定は読まれず、run と判定が変わりうる。だから OK を確かな OK とは書かず、注意にする。NG は、起動前に止めるほうが安全なので残す

## 選ばなかった案
- **`runsRoot` が無いときは NG にする**: 初回の `--check` が必ず失敗する。issue #197 の「`runsRoot` は作らない」という指定にも反する
- **`runsRoot` を作ってから点検する**: 点検で新しいディレクトリができる。点検は何も変えない、という約束に反する
- **一時リポジトリを `$TMPDIR` に作る（従来）**: `runsRoot` の下だけに効く設定を読めず、run と違う認証になる

## 関連
- 実装: `packages/orchestrator/src/check.ts`（`checkRemote`、`unsettled`）
- 文書: [docs/orchestrator.md](../orchestrator.md)「起動前の点検」
- 指示書: [docs/specs/issue-197.md](../specs/issue-197.md)
