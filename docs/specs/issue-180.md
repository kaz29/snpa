## 背景
`snpa start` の run が質問や失敗で止まっても、issue のラベルやコメントを見に行かないと気づけない。自分のトークンで動かしていると、GitHub の通知も基本的に自分には届かない。

[herdr](https://herdr.dev/)（AI エージェント向けの端末マルチプレクサ）には、外部の CLI が自分の状態を伝えるコマンドがある。これを使い、回答待ちになったことを、herdr の一覧と通知で分かるようにする。

## 動作
`snpa start` を herdr のペインの中で動かしたときだけ、全 run をまとめた 1 つの状態を herdr に伝える。設定は要らない。

上から順に調べ、最初に当てはまったものを伝える。

| 条件 | 状態 | メッセージの例 |
|---|---|---|
| 未解決の停止がある run が 1 件以上 | `blocked` | `回答待ち 2 件: issue-12, issue-15` |
| 実行中か、自動の再試行を待っている run が 1 件以上 | `working` | `実行中 1 件: issue-18` |
| どちらも無い | `idle` | なし |

- 「未解決の停止」の基準は、引数が `<runsRoot>` だけの `snpa reply` の一覧と同じにする
- 自動の再試行を待つ間は、人の対応が要らないので `blocked` にしない
- 前回の run の引き継ぎ（`recover()`）が済んだら最初の状態を伝え、その後は、状態かメッセージが変わったときに数秒以内に伝える
- 終わるときは、伝えた状態を取り消す

### 伝え方
herdr のペインの中では、環境変数 `HERDR_ENV=1`、`HERDR_BIN_PATH`、`HERDR_PANE_ID` が設定されている。3 つがそろっているときだけ、次のコマンドを呼ぶ。

```sh
"$HERDR_BIN_PATH" pane report-agent "$HERDR_PANE_ID" --source snpa --agent snpa --state blocked --message "回答待ち 1 件: issue-12" --seq <番号>
"$HERDR_BIN_PATH" pane release-agent "$HERDR_PANE_ID" --source snpa --agent snpa --seq <番号>
```

`--seq` は、再起動をまたいでも増え続ける値にする。前回以下の番号の報告は、herdr が無視する。

## 守ること
- 伝えるのに失敗しても、返事が無くても、run の処理と `snpa start` の終了を妨げない。呼び出しには短い時間切れを付ける
- 失敗は warn のログに残す。続けて失敗しても、同じログを繰り返さない
- 送るのは、状態、件数、runId だけにする。質問、停止の理由、issue の題名や本文は送らない
- シェルを通さずに呼ぶ。`GITHUB_TOKEN` や Claude の認証情報を、このコマンドの環境変数に渡さない
- `snpa start` が起動する sandbox と proposer には、`HERDR_` で始まる環境変数を渡さない。中で動く `claude` などが、同じペインに別の状態を伝えるのを防ぐため
- 実行時の依存は増やさない

## 受け入れ条件
テストでは、本物の herdr の代わりに、引数と環境変数を記録する偽のコマンドを使う。

- [ ] run が質問で止まると `blocked` が伝わり、回答して再開すると `working`、run がすべて終わると `idle` になる
- [ ] 回答待ちの run と実行中の run が両方あれば、`blocked` になる
- [ ] 自動の再試行を待つ間は `working` のまま
- [ ] 回答待ちの run を残して再起動すると、起動の後に `blocked` が伝わる
- [ ] 状態もメッセージも変わらなければ、issue の確認を繰り返しても、コマンドを呼ばない
- [ ] `SIGINT` と `SIGTERM` で終わるときに、状態が取り消される
- [ ] 上の環境変数がそろっていないときと、`--check` では、コマンドを呼ばない
- [ ] コマンドが無い、失敗する、終わらない、のどれでも、run は最後まで進み、`snpa start` も終了できる
- [ ] メッセージに、質問の文と issue の題名が入らない。コマンドの環境変数に認証情報が入らない
- [ ] sandbox と proposer に、`HERDR_` で始まる環境変数が渡らない
- [ ] `docs/orchestrator.md` と `packages/cli/README.md` に説明がある。本物の herdr では未確認であることも、`docs/orchestrator.md` に書く

## 手がかり
- 起動と終了は `packages/orchestrator/src/start.ts` の `start()`
- 未解決の停止がある run は `packages/orchestrator/src/reply.ts` の `openRunIds`、run の状態は `packages/orchestrator/src/orchestrator/state.ts` の `listStates`
- 子プロセスの環境変数は `packages/orchestrator/src/orchestrator/runner.ts` と `packages/orchestrator/src/adapters/command-proposer.ts`
- コマンドの書式は、herdr 0.9.5 の `--help` で確かめた。仕様は [Add Herdr support](https://herdr.dev/tui/docs/add-herdr-support/)

## 対象外
- `snpa run` と `snpa status --follow` からの報告
- run ごとにペインを開くこと
- herdr の新しいアプリ版（状態の伝え方が違う）
- herdr 以外への通知
