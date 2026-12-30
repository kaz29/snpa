blocked by #201

関連: #203（`docs/cloud.md` の「段階 1. 並べる」）

## 背景
マイクロサービスでは API ごとにリポジトリが分かれる。`snpa start` は 1 リポジトリ専用なので、リポジトリの数だけ起動する必要があり、同時に動く run の合計も抑えられない。

## 動作
`~/.snpa/projects/` にプロジェクトごとの設定を置き、1 つのプロセスでまとめて動かす。

```
~/.snpa/projects/
  order-api/
    config.yaml      # 今の設定と同じ形（1 ファイル = 1 リポジトリ）
    runs/            # clone と記録
  user-api/
    config.yaml
    runs/
```
```bash
snpa start --all --check         # 全部を点検
snpa start --all --max-runs 4    # 全部を常駐
```

置くのは設定と runs だけで、作業用の clone は置かない。

| 項目 | 決定 |
|---|---|
| 対象 | `~/.snpa/projects/*/config.yaml`。`--projects-dir <dir>` で場所を変えられる。`.` で始まる名前は無視する |
| 引数なしの `snpa start` | 変えない。`--all` と `-f`／`<config>` の併用は使い方の誤り |
| `runsRoot` | `--all` では省略でき、`<プロジェクト>/runs` になる。相対パスは、起動場所によって変わるので止める |
| 起動時の誤り | 全プロジェクトを検証し、誤りをまとめて示して、1 つも起動しない。`config.yaml` が無い、プロジェクトがシンボリックリンク、同じリポジトリや `runsRoot` の重複も誤りにする |
| 合計の上限 | `--max-runs`（既定 3）。各設定の `concurrency` も効く |
| 枠の順番 | 空き待ちの先着順。1 つのプロジェクトが、空いた枠を取り続けないようにする |
| 動作中の失敗 | tick はプロジェクトごとに独立させ、1 つの失敗や遅い clone でほかを止めない。ラベルの権限不足（D45）は、そのプロジェクトだけを止めてほかは続け、最後に 1 で終わる。全部止まったら終わる |
| ログ、herdr | ログの各行に `project` を足す。herdr には全プロジェクトを合わせた 1 つの状態を伝え、`order-api/issue-12` のように出す |
| トークン | 全体で 1 つの `GITHUB_TOKEN` |

## 作り方
- `packages/orchestrator/src/projects.ts`（新規）: 一覧、読み込み、検証、重複の検出
- `packages/orchestrator/src/start.ts`: `serve` を、1 プロジェクト分の組み立てと tick のループと、シグナル・herdr・終了の取りまとめに分ける。1 件のときも同じ経路を通す。`lockRunsRoot` と `claimOwner` は全プロジェクト分を先に行い、1 つでも失敗したら、取得済みの占有を手放して終わる
- `packages/orchestrator/src/orchestrator/slots.ts`（新規）: 全体の枠。確認と起動の間に await があり、並行する tick が上限を超えうるので、先に枠を予約し、起動しなければ返す
- `packages/orchestrator/src/orchestrator/orchestrator.ts`: `running.size >= concurrency` の判定を枠の予約に置き換える。`Deps` の `slots` は省略でき、省略時は今と同じ動作にする
- `packages/orchestrator/src/adapters/github.ts`: rate limit の待ち（`limitedUntil`）を、プロジェクトの間で共有する。`apiBase` が違うプロジェクトは、トークンを別のホストに送ることになるので、起動時の誤りにする
- `packages/orchestrator/src/herdr.ts`: 複数の `runsRoot` を受け取る
- `--check` は、プロジェクトごとに見出しを付けて順に表示する。NG が 1 件でもあれば 1
- `packages/cli/src/main.ts`、`completion.ts`: 使い方と補完

## 完了の条件
- [ ] 一覧、無視する名前、誤りの一括表示、リポジトリと `runsRoot` の重複、`runsRoot` の省略と相対パスのテストがある
- [ ] 枠の合計の上限、並行した予約、返却、先着順、取り下げた待ちが残らないことのテストがある
- [ ] 2 プロジェクトの issue がそれぞれ完了し、`--max-runs 1` では同時に 1 件しか動かない e2e がある
- [ ] 片方の GitHub が失敗、または権限不足でも、もう片方は続く e2e がある
- [ ] SIGTERM で全 sandbox が終わり、再起動で続きから動く e2e がある
- [ ] 1 リポジトリの `snpa start` の今のテストが、そのまま通る
- [ ] 待機中の GitHub API の要求数を数え、リポジトリが多いときの目安を README に書く
- [ ] `packages/cli/README.md`、`docs/orchestrator.md`、`docs/architecture.md`、`docs/cloud.md` を合わせ、`docs/decisions/` に決定を足す。D201 が `~/.snpa` を見送った理由（リポジトリとの対応を別に持つ）は、設定の `repo` で対応が分かるため当たらないことも書く
- [ ] `packages/cli/package.json` の `version` が公開済みなら上げる

## 対象外
- `blocked by <owner>/<repo>#N`（`docs/cloud.md` の段階 2）
- 一覧の表示（#204）
- `snpa watch` で複数の `runsRoot` を見張ること。`snpa reply` も今の形のまま
- 動作中のプロジェクトの追加と削除（再起動で反映する）
- プロジェクトごとのトークン
