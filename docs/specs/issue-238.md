## 概要
GitHub に約 3 分つながらないと、再開や再試行を待つ run がすべて `needs_human` で止まる。つながった後も、人が 1 件ずつ `resume` しないと進まない。

## 起きること
`startRetry` は、`getIssue` の失敗も `startFailed` に渡し、`retries` に数える。既定の設定（`maxRetries` 2、`retryBackoffMs` 60 秒）では、すぐ、1 分後、3 分後の 3 回で使い切る。ネットワークにつながる前に起動したときや、GitHub の障害で起きる。

「取得に失敗したら、何も決めずに次の機会に回す」（AGENTS.md）に合わない。

## やること
- `startRetry` の `getIssue` の失敗は `retries` に数えず、`retryBackoffMs` 後にやり直す。`state.json` は変えない
- git の失敗と、sandbox の起動の失敗は、今と同じく数える
- ログに、issue を取得できないのでやり直すことを出す

## 完了の条件
- `getIssue` が `maxRetries` を超えて失敗し続けても停止にならず、つながれば再開する
- その間、`retries` は増えない
- git の失敗が続いたときは、今と同じく停止になる
- `docs/orchestrator.md`「再試行の起動に失敗したとき」と、`getIssue` の失敗を数える今のテストを直す
