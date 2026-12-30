# D227: 回答案の状況は、orchestrator のイベントで伝える

## 決定
- 回答案を作り始めるときに、`orchestrator-events.jsonl` へ `draft_started`（`stopId`、`round`、`expiresAt`）を記録する。`expiresAt` は開始時刻 + `proposer.timeoutMs`
- `snpa start` は、作成の開始と成功を info のログに出す
- `snpa status` の一覧は、未解決の `blocked` の行に「回答案あり」「回答案を作成中」「回答案は作れませんでした」を添える。分からなければ何も添えない
- `snpa watch` は、作成の失敗を知らせ、往復の上限の停止は「回答案なし」にする
- D204 の「区分は `status.json` と `stops/` だけで決める」は変えない。イベントは行の補足にだけ使う

## 理由
- 回答案のファイルの有無だけでは、作成中、失敗、作らないを区別できず、待てばよいのかが分からない
- 期限が無いと、作成中に `snpa start` が落ちた停止が、いつまでも「作成中」に見える
- イベントは壊れたり欠けたりしうるので、区分と件数の根拠にはしない
- `proposal_round_limit` には `stopId` が無い。停止を書く前に記録されるので、前の停止の `stop_recorded` より後のものを、その停止の分とする

## 選ばなかった案
- **停止や回答案のファイルに状態を足す**: 停止のファイルは書き換えない。状況の記録は追記だけのイベントで足りる

## 残ること
- 作成中に `snpa start` が落ちたことは、`snpa watch` では知らせない
- run 1 件の詳細（`snpa status <run>`）と `snpa reply` には出さない

## 関連
- 実装: `packages/orchestrator/src/orchestrator/orchestrator.ts`、`log-view.ts`、`watch.ts`、`packages/sandbox/src/status-list.ts`
- 指示書: [docs/specs/issue-227.md](../specs/issue-227.md)
