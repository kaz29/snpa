## 背景
`snpa start --check` の git の点検は、run と違う場所で動く。

- `push`: `$TMPDIR` に作る一時 bare リポジトリから `git push --dry-run` する（`packages/orchestrator/src/orchestrator/git.ts` の `tryPush`）
- `cloneUrl`: `snpa start` を起動した場所で `git ls-remote` する（同 `remoteHasBranch`）
- run: `runsRoot` の下の clone から fetch と push をする

`includeIf "gitdir:..."` でディレクトリごとに認証（`core.sshCommand` など）を切り替えていると、点検と run で別の認証が使われうる。run では push できるのに、点検が `ERROR: Repository not found.` で NG になる、またはその逆が起きる（コードからの推定。実際の複数アカウントの環境では未確認）。

## やること
`cloneUrl` と `push` の点検を、`runsRoot` の下に作る一時リポジトリを git dir にして行う。

- どちらも `--git-dir <一時リポジトリ>` で動かす
- cwd は変えない（相対パスの `cloneUrl` が、今と同じ場所を指すように）
- `runsRoot` がまだ無ければ、存在するいちばん近い親の下に作る。点検は `runsRoot` を作らない
- 書き込めなければ、今と同じく `$TMPDIR` を使う（`runsRoot` の NG は今の点検が出す）
- 一時リポジトリは、点検の後に消す
- `docs/orchestrator.md` の「起動前の点検」を直す。`runsRoot` がまだ無いときは、run と判定が変わりうることも書く
- `packages/cli/package.json` の `version` が公開済みなら上げる

## 完了の条件
- [ ] `runsRoot` の下だけに効く `includeIf "gitdir:..."` の設定で、`cloneUrl` と `push` が OK になるテストがある。直す前のコードでは失敗する（`GIT_CONFIG_GLOBAL` と `url.insteadOf` でローカルの bare リポジトリに向ければ、GitHub は要らない）
- [ ] `runsRoot` が無い状態で点検しても、`runsRoot` は作られず、一時ディレクトリも残らない
- [ ] `pnpm typecheck` と `packages/orchestrator/test/check.test.ts` が通る
