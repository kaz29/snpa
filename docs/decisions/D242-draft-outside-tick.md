# D242: 回答案は `tick` の外で、プロジェクトごとに 1 件ずつ作る

## 決定
- `tick` は停止を記録したら、回答案を作る列に積んで先に進む。列はプロジェクト（`Orchestrator`）ごとで、1 件ずつ作る
- 結果は今と同じ `stops/<id>.draft.json` に書く。`state.json` に項目は足さない
- 作る直前と書く直前に、停止がまだ未解決かを `uid` で確かめる
- `snpa start` の終了では、作成中の proposer を子プロセスごと止める。失敗とは記録せず、次の起動で作り直す
- git の「別のプロセスグループで動かし、グループごと止める」処理を `process-group.ts` にして、git、proposer、`clean` で使う

## 理由
- 回答案の作成は最長 5 分かかり、`tick` の中で待つと、ほかの run の処理も、`--all` の全体の枠を待つほかのプロジェクトも止まる
- 回答案の有無はファイルで分かるので、列を保存しなくても、起動時の確認で作り直せる
- 番号（`stopId`）は、run を消して始め直すと再び使われるので、`uid` で比べる
- proposer は子プロセス（`claude` など）を起動するので、直接の子だけを止めると残る。`execFile` の上限は SIGTERM を送るだけなので、無視する `clean` は止まらない
- 別のプロセスグループには端末のシグナルが届かないので、終了するときに、こちらから止める。SIGHUP（端末を閉じたとき）も、`snpa start` では SIGINT / SIGTERM と同じ後始末をしてから止める。後始末をする処理が無いコマンドでは、止めてから SIGHUP で終わる

## 選ばなかった案
- **同時に複数件を作る**: AI の利用枠を一度に使う。回答案が遅れても、人は質問を見て回答できる

## 残ること
- `snpa start` が SIGKILL で落とされると、proposer は残る。`snpa propose claude` は自分の上限（既定 240 秒）で `claude` を止める
- 順番待ちの停止は `draft_started` がまだ無いので、`snpa status` は何も添えない

## 関連
- 実装: `packages/orchestrator/src/orchestrator/orchestrator.ts`、`process-group.ts`
- 指示書: [docs/specs/issue-242.md](../specs/issue-242.md)
