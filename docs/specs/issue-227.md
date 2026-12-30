## 背景
run が質問で止まってから回答案ができるまで（既定で最大 5 分）、`snpa start` にも `snpa status` にも変化が出ない。作成中なのか、失敗したのか、待てばよいのかが分からない。
作成を始めた記録が無いので、回答案のファイルの有無だけでは区別できない。

`snpa watch` は、回答案ができたことは知らせるが、作れなかったことは知らせない。`/snpa-watch` は「回答案はまだ無い」の停止で次の通知を待つので、待ち続けることがある。往復の上限で回答案を作らないときも同じ。

## 動作
### `snpa start`
```
14:11:47 🙋 issue-12  質問があるので止まりました: 不明点があり、進められません。
                      回答する: snpa reply /path/to/runs
14:11:49 💭 issue-12  回答案を作成しています
14:12:31 💡 issue-12  回答案を作成しました
                      回答する: snpa reply /path/to/runs
```
端末でなければ、同じ 2 つを info の JSON で出す。失敗の表示は今のまま。

### `snpa status` の一覧（`--all`、`--follow` を含む）
```
🙋 issue-12  質問 2 件  40 秒前に停止、回答案を作成中
```
未解決の `blocked` にだけ、上から順に当てはめて添える。

| 条件 | 表示 |
|---|---|
| `draft.json` が読める | 回答案あり |
| `draft.json` が壊れている | 添えない |
| その停止の最後の記録が `draft_failed` | 回答案は作れませんでした |
| 最後の記録が `draft_started` で、期限の前 | 回答案を作成中 |
| それ以外（古い記録、往復の上限、期限切れ、記録を読めない） | 添えない |

### `snpa watch`
```
issue-12: 停止 001（blocked、質問 2 件、回答案はまだ無い）
issue-12: 停止 001 の回答案を作れなかった
```

| 状況 | 知らせ方 |
|---|---|
| 停止を知らせた後に、作成が失敗した | 上の 2 行目を 1 回出す |
| 停止を見つけたとき、もう失敗していた | 停止の行を「回答案は作れなかった」にし、2 行目は出さない |
| 往復の上限で、回答案を作らない | 停止の行を「回答案なし」にする |
| 失敗の後、再起動で作り直せた | 今と同じ「回答案ができた」を出す |

`/snpa-watch` の手順では、「回答案を作れなかった」と「回答案なし」のときは待たずに、回答案なしで質問を人に伝える。

## 作り方
- `OrchestratorEvent` に `draft_started`（`stopId`、`round`、`expiresAt`）を足す。`expiresAt` は、開始時刻 + `proposer.timeoutMs`。作成中に `snpa start` が落ちても、「作成中」が残り続けないようにするため
- `orchestrator.ts` の `draftAnswers` で、記録とログを出す。再起動後の作り直しも同じ
- 文は `log-view.ts`、一覧は `packages/sandbox/src/status-list.ts`。一覧は `orchestrator-events.jsonl` を読むだけで、orchestrator のコードは import しない
- 見張りは `packages/orchestrator/src/watch.ts`。作成の失敗は `draft_failed`、往復の上限は `proposal_round_limit` の記録で見分ける。`proposal_round_limit` には `stopId` が無く、停止を書く前に記録されるので、前の停止の分と取り違えない
- 手順は `.claude/skills/snpa-watch/SKILL.md`（`snpa skill install` で配る原本）

## 守ること
- 一覧の区分、並び順、件数は変えない。`orchestrator-events.jsonl` が無い、壊れているときも、行は出す
- 回答案や質問の文は、ログ、一覧、見張りの通知に出さない。失敗の理由（`draft_failed` の `message`）も、一覧と見張りの通知には出さない

## 完了の条件
- [ ] 作成の開始と成功が、端末と JSON の両方のログに出るテストがある
- [ ] 成功、失敗、再起動後の作り直しで `draft_started` が残り、往復の上限では残らないテストがある
- [ ] 上の表の各行と、壊れた行が混ざった記録のテストがある
- [ ] `snpa watch` の表の各行のテストがある。記録が無い、壊れた行があるときも、今までの通知は出る
- [ ] `SKILL.md` の手順を直し、`docs/human-loop.md` の見張りの説明も合わせる
- [ ] `pnpm gen:jsonschema` を流し、`docs/contract.md`、`docs/orchestrator.md`、`docs/human-cli.md` を直す
- [ ] `docs/decisions/` に決定を足す（D204 の「区分は `status.json` と `stops/` だけで決める」は変えず、補足にだけイベントを使う）
- [ ] `packages/cli/package.json` の `version` が公開済みなら上げる

## 対象外
- 回答案の作成中に、ほかの run の処理が待たされること
- 作成中に `snpa start` が落ちたことを、`snpa watch` で知らせること
- `snpa reply`、run 1 件の詳細（`snpa status <run>`）の表示
