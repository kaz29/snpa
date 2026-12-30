blocked by #206

関連: #207

## 背景
`snpa status --follow` が見せるのは 1 件の run だけなので、複数の run を動かすと、その数だけ端末を開くことになる。`snpa watch` は全 run を見るが、出すのは停止や完了などの変化だけで、今の状態は分からない。

#206 の `snpa start --all` では、`runsRoot` がプロジェクトごとに分かれる。`~/.snpa/projects/*/runs` をまとめて渡しても、設定で `runsRoot` を変えたプロジェクトを見落とす。#207 の移し方（設定だけを移し、記録は元の場所のまま使う）では、この形になる。そこで、`start` と同じ `--all` でも見られるようにする。

## 動作
`snpa status [--follow] <dir>...` の `<dir>` に、runsRoot も渡せるようにする。

| `<dir>` | 動作 |
|---|---|
| 1 つで、直下か `out/` に `status.json` がある | 今までどおり、その run の詳細 |
| それ以外 | その下の run の一覧。複数渡せば、まとめて 1 つの一覧にする |

```
$ snpa status --follow ./runs
回答待ち 1 ・ 実行中 2 ・ 完了 5

🙋 issue-12  質問 2 件                 12 分前に停止
🔨 issue-15  実装（ループ 2/5）        8 分経過
👀 issue-18  レビュー（ループ 1/5）    3 分経過
🍺 issue-9   完了                      https://github.com/your-org/your-repo/pull/41
```

### `--all`
`snpa status --all [--follow] [--projects-dir <dir>]` で、`snpa start --all` と同じプロジェクトの run を 1 つの一覧にする。

| 項目 | 決定 |
|---|---|
| 対象 | `snpa start --all` と同じ探し方。各設定の `runsRoot`（省略時は `<プロジェクト>/runs`）を見る |
| 名前 | `order-api/issue-12`（#206 の herdr への報告と同じ） |
| 設定の誤り | `start` と違って、全体は止めない。読めないプロジェクトを「設定を読めません」と出し、ほかの表示は続ける |
| `runsRoot` がまだ無い、run が 0 件 | 誤りにしない。全体で 0 件なら、その旨を出して 0 で終わる。`--follow` は待つ |
| プロジェクトが 1 つも無い | 理由を示して 30 |
| `<dir>` との併用、`--all` の無い `--projects-dir` | 使い方の誤り（30） |
| `GITHUB_TOKEN` | 要らない。`snpa start` が動いていなくても見られる |
| `--follow` 中のプロジェクトの追加と削除 | 反映しない（`start --all` と同じ） |

### run の探し方
- `<dir>/<runId>`（`snpa start`）と `<dir>/<owner>/<repo>/<runId>`（`snpa run --spec` と `--issue`）を探す
- `out/status.json` か `stops/` があるディレクトリを run とみなし、その中は探さない。`work/` の clone の中身を run と間違えないため
- `.` で始まるディレクトリ（`.trash` など）とシンボリックリンクはたどらない
- 名前は `<dir>` からの相対パスで出す。`<dir>` が複数なら、どの `<dir>` のものかも分かるようにする

### 状態の決め方と並び
上から順に当てはめ、この順に並べる。

| 区分 | 条件 |
|---|---|
| 回答待ち | `stops/` の最後の停止が未解決。`stops/` が無い run では、`status.json` が `blocked`、`loop_exceeded`、`failed`、`cancelled` |
| 応答なし | `running` で、heartbeat が 2 分より古い（`isAlive`） |
| 実行中 | `running` |
| 再開待ち | 最後の停止は解決済み（`resumed`、`restarted`、`superseded`）だが、`status.json` は止まったときのまま |
| 完了 | `succeeded` |
| 終了 | 最後の停止が `aborted` か `issue_closed` で解決済み |

- 記録が壊れていて読めない run は、省かずに「記録を読めません」と、回答待ちの次に出す。ほかの run の表示は続ける
- 停止は、種類（質問の件数、ループの上限、失敗など）と、止まってからの時間を出す
- 未解決の停止が無く、`status.json` が `failed` で `error.retryable` なら、「失敗（再試行できます）」と添える。オーケストレーターの自動の再試行を待っている run は、`state.json` を読まないと見分けられず、「回答待ち」だけでは誤解を招くため
- 実行中は、フェーズ、ループ、今のフェーズの経過時間を出す
- 完了と終了は、合わせて新しい 5 件だけを出し、残りは件数を出す
- 質問や理由など、AI の書いた文は一覧に出さない。詳細は `snpa status <run のディレクトリ>` で見る
- 表示する文は、今の `status` と同じく `plainText` と `redact` を通す

### `--follow`
- 同じ画面を 1 秒ごとに書き換える。新しく始まった run も加わる
- 端末の幅を超える行は切り、高さを超える分は件数にまとめる。端末の大きさが変わっても崩れないようにする
- Ctrl+C で終わる（終了コード 0）。カーソルの表示を元に戻す。run には影響しない
- 端末でないとき（パイプなど）は、理由と、代わりに `snpa watch` を使えることを示して、30 で止める

### 終了コード
- 一覧を出せたら、run の状態によらず 0
- `<dir>` が無い、または渡した `<dir>` に run が 1 件も見つからないときは、理由を示して 30。`--follow` で始めた後に run が無くなっても、終わらずに待つ
- `--all` のときは、上の `--all` の表に従う

## 作り方
- 一覧の本体は `packages/sandbox` に置き、`status.ts` のフェーズ名と時間の表示、`follow.ts` の `fitWidth` を使う。停止は `packages/common` の `readStops` で読む
- 一覧の本体は、名前と runsRoot の組を受け取る関数にし、`<dir>...` と `--all` で同じものを使う
- `--all` の対象は `packages/cli` で決める。#206 の `packages/orchestrator/src/projects.ts` で設定を読み、上の関数に渡す。`projects.ts` が誤りを全体でしか返さないなら、プロジェクトごとに受け取れるようにする。`snpa start --all` の動作は変えない
- sandbox から orchestrator のコードは import せず、`state.json` も読まない。契約（`schema.ts`）は変えない
- run のファイルは読むだけで、何も書かない。実行時の依存は増やさない

## 採らない案
- Web UI: 待ち受けの安全対策と画面の保守が増える。端末の一覧で足りなければ、改めて考える
- 新しいコマンド: 今の `status` は runsRoot を渡すとエラーになるだけなので、広げても今の使い方は変わらない
- `--all` だけにする: 1 リポジトリの `snpa start` と、`snpa run` の run を見られない

## 完了の条件
- [ ] 2 つの配置の run を見つけ、`work/` の中や `.trash` を run と間違えないテストがある
- [ ] 表の各区分と、並びのテストがある
- [ ] 再試行できる失敗に「失敗（再試行できます）」が付くテストがある
- [ ] 壊れた記録が 1 件あっても、ほかの run を表示するテストがある
- [ ] 複数の `<dir>`、`<dir>` が無い、run が無い場合のテストがある
- [ ] `--follow` で、状態の変化と新しい run が表示に反映され、端末でなければ止まるテストがある
- [ ] `--all` で、`runsRoot` を省略したプロジェクトと、別の場所にしたプロジェクトの run を、まとめて表示するテストがある
- [ ] `--all` で、壊れた設定が 1 件あっても、ほかのプロジェクトを表示するテストがある
- [ ] `--all` で、プロジェクトが無い、run が 0 件、`--projects-dir`、使い方の誤りのテストがある
- [ ] `--all --follow` で、2 つのプロジェクトの変化が表示に反映されるテストがある
- [ ] 1 件の run を渡したときの `status` と `status --follow` の今のテストが、そのまま通る
- [ ] 使い方の表示、シェルの補完、`packages/cli/README.md`、`docs/human-cli.md` を合わせる（`docs/human-cli.md` の「複数の run の表示は出さない」も直す）
- [ ] `docs/decisions/` に決定と理由を足す。`packages/cli/package.json` の `version` が公開済みなら上げる
- [ ] `pnpm typecheck` と、関係するテストが通る

## 対象外
- 一覧からの回答、停止、run の選択などの操作
- 通知（`snpa watch` と herdr への報告が担う）
- 1 件の詳細表示の変更


## 確定事項（Issue #204 / 承認: kaz）

### multi-dir-partial-empty: `snpa status` に複数の `<dir>` を渡し、どれも存在するが、一部の `<dir>` だけ run が 0 件のときは、どうしますか（`--follow` の開始時も含みます）。

複数の `<dir>` を渡したときは、全部を合わせて run が 0 件の場合だけ、理由を示して 30 で終わる。1 件でも見つかれば一覧を出して 0 で終わり、run が 0 件の `<dir>` は「run がありません」と `<dir>` の名前を添えて示す。`--follow` の開始時も同じ判定とし、始めた後にその `<dir>` に run ができれば一覧に加える。存在しない `<dir>` が 1 つでもあれば、ほかに run があっても、理由を示して 30 で終わる。

### dir-is-run-itself: 一覧になる場合に、渡した `<dir>` 自体が run（`out/status.json` か `stops/` がある）なら、その run を一覧に含めますか。たとえば `snpa status runs/issue-1 runs/issue-2`（`runs/*` を含む）や、`stops/` だけがあって `status.json` が無い run を 1 つ渡した場合です。

一覧を出す場合に、渡した `<dir>` のどれか 1 つでもそれ自体が run（`out/status.json` か `stops/` がある）なら、一覧を出さず、その `<dir>` と理由を示して 30 で終わる。`stops/` だけがあり `status.json` が無い run を 1 つだけ渡した場合も同じ。`status.json` がある run を 1 つだけ渡した場合は、今までどおり詳細を出す。

### all-duplicate-runsroot: `snpa status --all` で、複数のプロジェクトの `runsRoot` が同じ場所を指す場合は、どう表示しますか。

`--all` で、複数のプロジェクトの `runsRoot` が同じ場所を指す場合は、一覧を出さず、重なったプロジェクトの名前と理由を示して 30 で終わる。`--follow` も始めない。


## 確定事項（Issue #204 / 承認: kaz）

### resolved-stop-without-status: 最後の停止が `resumed`・`restarted`・`superseded` で解決済みで、`out/status.json` が無い run は、一覧のどの区分にしますか（回答を適用して再開した直後で、sandbox がまだ status.json を書いていない場合など）。

最後の停止が `resumed`・`restarted`・`superseded` で解決済みで、`out/status.json` が無い run は「再開待ち」とする。`status.json` が無いことだけを理由に「記録を読めません」とはせず、一覧からも省かない。新しい `status.json` が書かれたら、その内容で区分を決め直す。

### overlapping-dirs-same-run: 渡した場所が重なって、同じ run が 2 回見つかる場合はどうしますか。例は `snpa status ./runs ./runs`、`./runs` と `./runs/owner` の併用、`--all` で、あるプロジェクトの `runsRoot` が別のプロジェクトの `runsRoot` の中にある場合です。

渡した `<dir>` どうし、または `--all` のプロジェクトの `runsRoot` どうしが重なる場合（同じ場所と、一方が他方の中にある入れ子）は、一覧を出さず、重なった場所と理由を示して 30 で終わる。`--follow` も始めない。重なりは、シンボリックリンクを解決した実体のパスで判定する。
