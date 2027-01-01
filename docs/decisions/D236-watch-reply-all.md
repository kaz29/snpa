# D236: `snpa watch --all` / `reply --all` で、`start --all` の run をまとめて見る

## 背景
`watch` と `reply` が受け取る `runsRoot` は 1 つで、プロジェクトの数だけ見張りが要った。プロジェクトの置き場を渡しても誤りにならず、何も知らせない見張りに 1 時間ほど気づけなかった。

## 決定
- 対象は `start --all` / `status --all` と同じ。設定を読んで各プロジェクトの `runsRoot` を使う。読み込みと重なりの検出は `packages/cli` で行う（`findOverlaps` は sandbox にあり、orchestrator は import しない）
- run は `<プロジェクト>/issue-<N>` で示す。番号はプロジェクトの間で重なる
- `reply --all` は表示だけ。回答を書くコマンドは `<runsRoot>` を指定する形のままにし、書く先を 1 つに定める
- `watch --all` は、1 つの `runsRoot` が無くなっても読めなくなっても終了しない。ほかのプロジェクトの停止に気づけなくなるため。変化は 1 回だけ知らせ、戻ったら再開する。`--all` の無い `watch` は、今と同じく終了コード 1 で終わる
- 置き場かどうかは、直下のディレクトリに `config.yaml` があるかで見分ける。run のディレクトリの直下に `config.yaml` は無いので、まだ run の無い `runsRoot` は誤りにならない
- 起動してから一度も読めていない `runsRoot` は、読めた最初の回も `--since` より前の出来事を知らせない。古い完了がまとめて通知されるのを避けるため
