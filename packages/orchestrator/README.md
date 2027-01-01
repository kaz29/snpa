# @snpa/orchestrator

Symphony 方式のポーリング型オーケストレーター。状態はトラッカーのラベルと `runs/<runId>/` のファイルにのみ持つ（DB なし）。

## 起動
```bash
export GITHUB_TOKEN=...
snpa init             # 対象リポジトリの中で、.snpa/config.yaml を作る（--project なら ~/.snpa/projects に作る）
snpa start --check    # 起動せずに、設定と前提を点検する
snpa start            # 別の場所の設定は -f <path>
```
`snpa` は [packages/cli](../cli) のコマンド（`npm install -g @snpa/cli` で入る）。リポジトリの中では `node packages/cli/bin/snpa.mjs` で動く。設定の相対パスは、起動した場所から見る。トークンに必要な権限と、点検の内容は [docs/orchestrator.md](../../docs/orchestrator.md)「起動」。

## Issue の書き方
- 本文に `spec: <指示書のパス>` の行
- ラベル `stack:<名前>`（無ければ config.defaultStack）
- `blocked by #N`（N が open の間は着手しない）
- 着手は `ai:ready` ラベル

## ラベルの遷移
`ai:ready` → `ai:running` → `ai:review`（PR 完了）

止まると `ai:blocked`（質問あり）/ `ai:loop-exceeded` / `ai:failed` / `ai:needs-human` になり、内容を `runs/<runId>/stops/` に書く。人が `replies/` に回答を書くと、再開（`ai:running`）または中止（ラベルなし）する。`ai:blocked` 以外は `ai:ready` の付け直しでも仕切り直せる。

実行中の run を 1 件だけ止めるには、`ai:running` を外すか、`ai:needs-human` を付ける。1 分ほどで止まって `ai:needs-human` になり、`resume` で続けられる。やめるなら issue を閉じる（[docs/stop-run.md](../../docs/stop-run.md)）。

## 停止への回答
`snpa reply` で回答する。`runsRoot` は設定と同じ場所を指定する。

```bash
snpa reply ./runs                               # 未解決の停止と回答案を表示
snpa reply ./runs issue-12 resume --use-draft   # 回答案のまま再開
snpa reply ./runs issue-12 resume --answer='b1=最大50' --instructions "変更は小さく"
snpa reply ./runs issue-12 abort                # 中止
snpa reply --all                                # start --all の全プロジェクトの停止を表示（表示だけ）
```

`snpa start --all` の run は、`snpa watch --all` と `snpa reply --all` でまとめて扱う（[packages/cli/README.md](../cli/README.md)「全プロジェクトをまとめて見張る」）。

`runs/` に書ける人は誰でも承認できる。アクセス制限はマシンとディレクトリの権限で行う。形式と動作は [docs/human-loop.md](../../docs/human-loop.md)。

## 記録の集計
`snpa report` は、`runs/` の記録から、結果、起動とループの回数、フェーズごとの時間、テストとレビューの結果、止まった理由、質問の種類、エラーの code を数える。`--json` で JSON になる。

```bash
snpa report ./runs
```

- 指示書、質問、指摘、エラーの文、スタックの名前などは出さない。出るのは数と種類、run の番号だけなので、案件の内容を見せずに共有できる
- 読むだけなので、常駐中に動かしてよい。読めない記録は数だけを示し、残りを集計する
- `runs/issue-<N>/` は issue を閉じて 14 日（`runsRetentionDays`）で消える。続けて見たいときは、消える前に集計を保存する
- `snpa run --spec` で人が直接動かした run（`~/.snpa/runs`）は対象外

## 構成
- `src/start.ts` `snpa start` の処理（設定の読み込み、常駐のループ、シグナル）
- `src/orchestrator/` 本体（状態遷移、再試行、stall 検知、停止の記録と回答による再開）
- `src/init.ts` `snpa init` の処理、`src/default-config.ts` 既定の設定の場所と、追跡の確認
- `src/check.ts` 起動前の点検
- `src/adapters/` GitHub Issues（REST）、外部コマンド型の提案 AI
- `src/proposer/` 回答案を作るコマンド（`claude-cli.ts` / `copilot-cli.ts`）。`snpa propose` で呼ぶ
- `src/reply.ts` `snpa reply` の処理（停止の表示と回答の書き込み）
- `src/report.ts` `snpa report` の処理（記録の集計）
- `src/watch.ts` `snpa watch` の処理（記録の見張り。読むだけで、何も書かない）
- `scripts/fake-sandbox.ts` 契約だけを実装した偽 CLI（e2e テスト用）
