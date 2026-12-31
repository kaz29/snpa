関連: #206（`snpa start --all`。複数の `runsRoot` の見張りは対象外にしていた）、#204（`snpa status --all`）

## 背景
`snpa start --all` で動かしている run を、`/snpa-watch` でまとめて見張れない。`snpa watch` と `snpa reply` が受け取る `runsRoot` は 1 つだけなので、プロジェクトの数だけ見張りを起動する必要がある。

また、プロジェクトの置き場を渡しても誤りにならない。実際に `/snpa-watch ~/.snpa/projects` で起動したところ、`watch` は `監視開始` を出したまま何も知らせず、`reply` は「未解決の停止はありません」と表示した。run は `~/.snpa/projects/<名前>/runs` で動いていて、1 時間ほど気づけなかった。

## 動作
```bash
snpa watch --all --projects-dir <dir> --since <ISO 時刻>
snpa reply --all --projects-dir <dir>      # 全プロジェクトの未解決の停止を表示する
```
```
監視開始 2026-12-31T01:05:29.368Z
order-api/issue-12: 停止 001（blocked、質問 2 件、回答案あり）
user-api/issue-12: 完了 https://github.com/...
```

| 項目 | 案 |
|---|---|
| 対象 | `snpa start --all` / `status --all` と同じ。`readProjects` で設定を読み、各プロジェクトの `runsRoot` を使う（`<名前>/runs` と決めつけない） |
| run の名前 | `<プロジェクト>/issue-<N>`。`issue-<N>` はプロジェクトの間で重なる |
| `reply --all` | 表示だけ。「答えるには」には、そのプロジェクトの `runsRoot` を入れた今の形のコマンドを出す。回答を書くコマンドの形は変えない |
| 設定を読めないプロジェクト | 名前と、`snpa start --all --check` で理由を確認できることを示し、残りは続ける（`status --all` と同じ） |
| `runsRoot` がまだ無いプロジェクト | 誤りにせず、できたら見張る |
| `runsRoot` の重なり | 誤りにして止める（`status --all` と同じ） |
| 併用 | `--all` と `<runsRoot>`、`--all` の無い `--projects-dir` は、使い方の誤り |
| 動作中のプロジェクトの追加と削除 | 反映しない。`snpa start --all` と同じく、起動し直す |
| `--all` 無しで置き場を渡したとき | `watch` も `reply` も誤りにし、`--all` を案内する。まだ run の無い、正しい `runsRoot` は誤りにしない |

`watch` は今と同じく読むだけで、質問や理由などの AI の書いた文を出さない。

### スキル `/snpa-watch`
- 引数で `--all`（と `--projects-dir <dir>`）を受け付け、`watch --all` と `reply --all` を使う。`<runsRoot>` を渡す今の使い方も残す
- 引数にプロジェクトの置き場を渡されたら、`--all --projects-dir <dir>` として扱う
- run は、報告、質問ダイアログ、確認、通知のすべてで `<プロジェクト>/issue-<N>` と書く。違うプロジェクトの同じ番号を取り違えないため
- 回答は、`reply --all` の「答えるには」に出た `runsRoot` に渡す。渡す直前の確認は、同じ `runsRoot` の `snpa reply` で行う

## 作り方
- `packages/orchestrator/src/watch.ts`: 見張る対象を、名前付きの `runsRoot` の一覧にする。1 つのときの出力は変えない
- `packages/orchestrator/src/reply.ts`、`reply-view.ts`: `--all` の表示
- `packages/cli/src/status-all.ts` の、設定を読んで `runsRoot` の一覧と注意書きを作る部分を、`watch` / `reply` と共有する。`findOverlaps` は `@snpa/sandbox` にあり、orchestrator からは import できない。組み立ては `packages/cli` で行う
- `packages/cli/src/main.ts`、`completion.ts`: 使い方と補完
- `.claude/skills/snpa-watch/SKILL.md`

## 完了の条件
- [ ] 2 プロジェクトに同じ番号の run があるとき、`watch --all` がそれぞれの停止と完了を、プロジェクト名付きで知らせるテストがある
- [ ] `watch --all` で、設定を読めないプロジェクトと、`runsRoot` がまだ無いプロジェクトがあっても、残りを見張るテストがある。後からできた `runsRoot` の run も知らせる
- [ ] `config.yaml` で `runsRoot` を別の場所にしたプロジェクトも見張るテストがある
- [ ] `reply --all` が全プロジェクトの停止を示し、「答えるには」のコマンドをそのまま実行すると、正しいプロジェクトに回答が書かれるテストがある
- [ ] `watch` と `reply` に置き場を渡すと誤りになり、`--all` を案内するテストがある。空の `runsRoot` は誤りにならない
- [ ] 併用の誤りと、`runsRoot` の重なりのテストがある
- [ ] `--all` を付けない `watch` と `reply` の今のテストが、そのまま通る
- [ ] スキルのテスト（`snpa-watch-skill.test.ts`、`skill.test.ts`）と、補完のテストを合わせる
- [ ] `packages/cli/README.md`、`packages/orchestrator/README.md`、`docs/human-loop.md`、`docs/human-cli.md`、`AGENTS.md` のうち、使い方に触れているところを合わせ、`docs/decisions/` に決定を足す
- [ ] `packages/cli/package.json` の `version` が公開済みなら上げる

## 対象外
- `snpa reply --all` で回答を書くこと
- `snpa report` の `--all`
- 動作中のプロジェクトの追加と削除


## 確定事項（Issue #236 / 承認: kaz）

### watch-all-root-lost: `snpa watch --all` の実行中に、1 つのプロジェクトの `runsRoot` だけが無くなった場合（削除、移動、ディスクの取り外しなど）や、読めなくなった場合、どうしますか。全体を終了しますか。それとも、そのプロジェクトを知らせたうえで、残りの見張りを続けますか。

`snpa watch --all` の実行中に、あるプロジェクトの `runsRoot` が無くなった場合や読めなくなった場合は、全体を終了せず、残りのプロジェクトの見張りを続ける。

- 該当するプロジェクトについて、`<プロジェクト>: runsRoot が無くなりました（残りの見張りは続けます）` または `<プロジェクト>: runsRoot を読めません（残りの見張りは続けます）` を 1 行出す。同じ状態が続く間は繰り返さない。
- `runsRoot` がまた読めるようになったら、`<プロジェクト>: runsRoot の見張りを再開しました` を 1 行出し、見張りを再開する。知らせ済みの停止と完了は再び知らせず、見張れなかった間に起きた停止と完了は知らせる。
- 見張り始めたときから `runsRoot` がまだ無いプロジェクトは「無くなった」と扱わず、この行を出さない。
- すべてのプロジェクトの `runsRoot` が無くなった場合や読めなくなった場合も、終了せずに戻るのを待つ。
- `--all` を付けない `snpa watch <runsRoot>` の動作は変えない（今と同じく、`runsRoot` が無くなったら終了コード 1 で終わる）。
- `/snpa-watch` は、これらの行を受け取ったら、プロジェクト名を付けて人に報告し、見張りを続ける。
- 1 つのプロジェクトの `runsRoot` が無くなっても、読めなくなっても、残りの停止と完了を知らせ、戻った後は見張りを再開することをテストで確かめる。
