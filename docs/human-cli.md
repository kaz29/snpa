# 人用コマンド（`run --spec` / `run --issue` / `status` / `doctor`）

オーケストレーターを使わず、人が手元から 1 つの指示書を実装させるためのコマンドの設計（#19）。準備は `packages/sandbox/src/prepare.ts`。
フローそのものは [impl-loop.md](impl-loop.md) と [finalize.md](finalize.md)、契約は [contract.md](contract.md)。

> **状態: 実装済み（#19）。GitHub と本物の Claude で確認済み**（下記「GitHub での確認」）。決定は [decisions.md](decisions.md) の D30、D31。

## 要点
1. **人の作業ディレクトリには触らない**。専用の clone を作り、その中で実装する
2. **指示書 1 つにつき run は 1 つ**。runId は指示書のパスから決まり、同じコマンドをもう一度打てば続きから動く
3. **質問への回答は、指示書を直して打ち直すだけ**。`stops/` や `replies/` は使わない
4. **`request.json` を組み立てた後は、`run --request` と同じ処理を通る**。フローを 2 つ持たない

## 使い方

```bash
cd ~/dev/my-app                       # 対象リポジトリの、普段の clone
export GITHUB_TOKEN=$(gh auth token)  # Claude の認証情報も必要（container.md）
snpa doctor --stack node-pnpm
snpa run --spec docs/spec/paging.md --stack node-pnpm
```

| 引数 | 既定 | 意味 |
|---|---|---|
| `--issue <番号>` | `--spec` とどちらか | issue の本文を指示書にする（下記「issue の本文から動かす」）。対象リポジトリの clone の中で実行する |
| `--spec <path>` | `--issue` とどちらか | 指示書。今いる場所からのパス。git リポジトリの中にあること。未コミットでもよい |
| `--stack <name>` | 必須 | スタック名 |
| `--stacks-dir <dir>` | `~/.snpa/stacks` | 利用者のスタックの置き場。同梱のスタックは常に使える（[cli-spec.md](cli-spec.md)「置き場所」） |
| `--max-loops <N>` | 5 | 1〜50。オーケストレーターの既定と同じ |
| `--base <branch>` | `origin` の既定ブランチ | 作業ブランチの起点と、PR の宛先 |
| `--name <name>` | 指示書のパスから作る | runId を自分で決める。同じ指示書で最初からやり直すときにも使う |
| `--github <owner/repo>` | `origin` の URL から読む | `origin` が github.com でないときは必須 |
| `--github-api <url>` | `https://api.github.com` | GHES 用 |
| `--runs-root <dir>` | `~/.snpa/runs` | run の置き場所 |

`--request` とは同時に使えない。

### issue の本文から動かす
```bash
snpa run --issue 12 --stack node-pnpm
```
本文を `docs/specs/issue-12.md` として専用の clone にコミットし、その後は `--spec` と同じように動く（#154）。本文の整形は、オーケストレーターと同じ（[issue-spec.md](issue-spec.md)）。以下で「指示書を直す」とあるところは、issue の本文を直す。

| もの | 値 |
|---|---|
| runId とブランチ | `run-issue-12`、`ai/run-issue-12`。`--name` で変えられる。オーケストレーターの `issue-12` とは重ならない |
| 題名 | issue の題名。コミットと PR に `(#12)` と `Closes #12` が入る |
| 取得するリポジトリ | PR を作るのと同じリポジトリ（`origin` か `--github`） |

- **`ai:ready` も、本文がいつ編集されたかも見ない**。実行した人が、内容に責任を持つ
- 本文に `spec: <パス>` の行があれば、止めて `--spec` を案内する。手元のファイルとリモートのファイルのどちらを使うかを、勝手に決めないため
- PR の番号、閉じた issue、空の本文なら止める
- 質問への回答も本文に書く。オーケストレーターのように「確定事項」を追記することはない

## 流れ

```mermaid
flowchart TD
  S(["snpa run --spec"]) --> C{"前提はそろっている？<br/>指示書・スタック・認証・GitHub"}
  C -- いいえ --> X([30。何も作らない])
  C -- はい --> D{"この指示書の<br/>run がある？"}
  D -- 無い --> N["origin から clone<br/>作業ブランチを作る"]
  D -- "ある・実行中" --> Y([30。二重に動かさない])
  D -- "ある・止まっている" --> R["リモートの変更を取り込む<br/>（fast-forward のみ）"]
  N --> P{"指示書は clone の<br/>ものと同じ？"}
  R --> P
  P -- 違う --> W["clone に写してコミット<br/>docs(spec): …"]
  P -- 同じ --> Q
  W --> Q["request.json を書く"]
  Q --> E["run --request と同じ処理"] --> F["結果と、次にすることを表示"]
```

## 決めること 1: どこで実装するか

| 案 | 判断 |
|---|---|
| **専用の clone を作る** | **採用**。実行中も人は自分の作業を続けられる。オーケストレーターの `work/` と同じ形なので、既存の処理がそのまま使える |
| 人の clone で直接動かす | 不採用。CLI は始める前に、未コミットの変更を `git stash` に退避し、テストが作ったファイルを消す。人の作業中の変更に触れてしまう |
| `git worktree` | 不採用。`.git` がファイルになり、`.git` を読み取り専用で重ねる仕組み（D21）が使えない |

- clone 元は、人の clone の `origin`。**push していないコミットは含まれない**。始めるときに、起点のブランチと SHA を表示する
- 人の clone の `.git/config` は引き継がない。認証は、オーケストレーターと同じくホスト全体の git の設定を使う。コミットする人の名前だけは、人の clone で決まるものを使う
- clone は `work.tmp` に作り、終わったら `work` に改名する。途中で落ちても、作りかけを使わない

## 決めること 2: 名前と置き場所

`docs/spec/paging.md` の例:

| もの | 値 | 決め方 |
|---|---|---|
| runId | `spec-paging-a6d676` | `spec-<ファイル名>-<リポジトリ内のパスのハッシュ 6 桁>` |
| ブランチ | `ai/spec-paging-a6d676` | `ai/<runId>` |
| `workdir` | `~/.snpa/runs/<owner>/<repo>/<runId>/work` | |
| `outputDir` | `~/.snpa/runs/<owner>/<repo>/<runId>/out` | |

- ファイル名のうち使えない文字は `-` にする。日本語だけの名前でも、ハッシュで区別できる
- 別のディレクトリにある同じ名前の指示書も、ハッシュが違うので混ざらない
- `--name paging-2` なら、runId は `paging-2`、ブランチは `ai/paging-2`。オーケストレーターと重なる `issue-<N>` は使えない
- 日時を runId に入れる案は不採用。打ち直すたびに別の run になり、続きから動かせない
- 対象リポジトリの中に置く案は不採用。`.gitignore` の追加が要り、漏れるとテストや lint が clone の中まで見に行く

## 決めること 3: もう一度打ったとき

前回の `status.json` を見て、`loopStart` を決める。

| 前回の終わり方 | 指示書 | `loopStart` | 起きること |
|---|---|---|---|
| 初めて | — | 0 | 仕様分析から |
| `blocked` | どちらでも | 前回のループ番号 | 分析で止まったなら 0 なので分析から。ループの途中なら、そのループから |
| `failed` / `cancelled` / 強制終了 | 同じ | 前回のループ番号 | 中断したループから。承認済みなら push から |
| `failed` / `cancelled` / 強制終了 | 直した | 0 | 新しい指示書で分析から |
| `loop_exceeded` / `succeeded` | どちらでも | 0 | 回数を数え直す。コミット、レビューの指摘、PR は引き継ぐ |

- 自動の再試行はしない。人が見ているので、打ち直してもらう
- `mode` は 2 回目から `resume`。`resolutions` は常に空にする。回答は指示書に書かれているので、別に渡す必要が無い
- base の SHA は、初回の `request.json` のものを使い続ける。`--base` を途中で変えるとエラー
- heartbeat が 2 分以内なら実行中とみなして断る（`clean` と同じ判定）
- 初回なのにリモートに同じブランチがあれば止める。別の人やマシンの run に積まないため。`--name` で別の名前にする

### 指示書の扱い
- 手元の指示書を正とし、clone のものと違えば、作業ブランチにコミットする。**指示書は PR に入り、GitHub に push される**
- GitHub 上で作業ブランチの指示書も直されていて、手元と違うときは、取り込んだうえで一度だけ止める。人が必要な変更を手元のファイルに移してから打ち直すと、手元の内容を使う（毎回止めると、両方を合わせた内容では進められない）
- `.gitignore` の対象、シンボリックリンク、リポジトリの外にある指示書は断る

## 決めること 4: issue が無いこと

オーケストレーターの run では、コミットの題名に `(#N)`、PR に `Closes #N` が入る。人用では番号が無い。

- 契約の `issue.id` を任意にした。無ければ、`(#N)` と `Closes #N` を書かない
- `issue.title` には、指示書の最初の `# 見出し` を使う。無ければファイル名
- 省略を許すだけなので、`schemaVersion` は 1 のまま。オーケストレーターは今までどおり必ず渡す
- runId を `issue.id` に入れる案は不採用。`Closes #spec-paging-a6d676` のような、意味の無い参照ができる

## GitHub のリポジトリ
[finalize.md](finalize.md) では、clone の URL から推測しないと決めた。人用では毎回書くのは手間で漏れやすいので、**確実に読めるときだけ**使う。

| `origin` | 扱い |
|---|---|
| `https://github.com/o/r(.git)`、`git@github.com:o/r.git`、`ssh://git@github.com/o/r.git` | `o/r` を使い、始めるときに表示する |
| それ以外（SSH の別名、GHES、ローカルのパス） | `--github` が無ければ、clone する前に 30 で止める |

## 表示

実行中は、フェーズの開始と終了、テスト、レビュー、警告、使ったモデルなどの記録を 1 行ずつ出す。コンテナの出力は量が多いので、`out/cli.log` に書く。終わったら、`status` と同じ内容と、次にすることを出す。

```
spec-paging-a6d676  不明点があり、止まっています（blocked）
  フェーズ   仕様分析（ループ 0/5）
  ブランチ   ai/spec-paging-a6d676（0123456、push 済み）
  時間       2 分 10 秒（12/27 14:03 に終了）

確認したいこと（1 件）
  1. ページサイズの上限と既定値はいくつにするか
     根拠: docs/spec/paging.md「取得件数」に数値が無い
     影響: テストの境界値が決められない
     案:   最大 100 / 既定 20 — 既存の一覧 API と揃える

次にすること
  docs/spec/paging.md に答えを書き足して、同じコマンドをもう一度実行してください
```

| 終わり方 | 次にすること |
|---|---|
| `succeeded` | PR の URL。取り込んだ後の片付けのコマンド（`snpa clean --output-dir …`） |
| `blocked` | 指示書に答えを書き足して、打ち直す |
| `loop_exceeded` | 残った指摘を見て、指示書を直すか、作業ブランチに直接 push してから、打ち直す |
| `failed` | エラーの内容。再試行できるものは、そのまま打ち直す |
| `cancelled` | 打ち直せば続きから動く |

### `status <dir>`
- `outputDir` のほか、その親（`runs/issue-12` など）も受け取る。オーケストレーターの run にも使える
- 「次にすること」は出さない。答え方が、人用（指示書を直す）とオーケストレーター（`replies/`）で違うため
- `running` なのに heartbeat が 2 分より古ければ、「応答がありません」と出す
- 直近の起動で出た警告も出す。途中のコミットを push できなかったことなどは、警告にしか残らない
- AI の書いた文が入るので、端末の表示を操作する制御文字、双方向制御文字、端末に見えない文字は取り除く
- 終了コードは、読めれば run の状態によらず 0。ファイルが無い、壊れているときは 30

### `doctor`
#19 で次の 2 つを足した。それまでは、足りなくても「前提はそろっています」と表示されていた。

| 項目 | 結果 | 理由 |
|---|---|---|
| `GITHUB_TOKEN` | 無ければ NG（有無だけを見る） | 無いと run は `GITHUB_NOT_CONFIGURED` で止まる（#18 で必須になった） |
| git の `user.name` / `user.email` | 無ければ注意 | 人用では `GIT_IDENT_MISSING` で止まる。オーケストレーターは環境変数で渡すので、NG にはしない |

## 終了コード
run が始まった後は契約のまま（0 / 10 / 20 / 30 / 40 / 130）。始まる前は `status.json` を書かず、理由を stderr に出す。引数や前提の誤りは 30、clone や fetch の失敗は 10。

## 具体例

| 場面 | 起きること |
|---|---|
| 1. 未コミットの指示書で初めて実行 | clone → 指示書をコミット → 実装 → Draft PR。人の clone は変わらない |
| 2. 不明点で止まり、指示書に答えを書いて打ち直す | 指示書の変更がコミットされ、分析からやり直す |
| 3. ループ 2 の途中で Ctrl-C を押し、打ち直す | ループ 2 からやり直す |
| 4. 上限で止まり、人が作業ブランチに修正を push して打ち直す | 修正を取り込み、ループ 1 から数え直す |
| 5. PR のレビュー後、指示書を直して打ち直す | 同じ PR にコミットが積まれる |
| 6. 最初からやり直したい | `--name paging-2` で別の run にする |

## 制限
- 指示書だけがコミットされていて実装が空でも、差分があるので `NO_CHANGES` にならず、PR ができる
- 手元の未コミットの指示書は、PR を取り込んだ後の `git pull` で「上書きされる」と断られることがある。手元のものを消してから pull する
- PR を取り込んだ後に同じ run を続けると、古い起点の上に積むことになる。別の変更は `--name` で新しい run にする
- 準備中に `kill` で `snpa` だけを止めると、git の通信用のプロセスが、リモートの応答が終わるまで残ることがある。端末の Ctrl-C では残らない
- 同じ指示書の run を、最初の clone の間に 2 つ同時に始めた場合は検出できない
- run のファイルは自動では消えない。issue が無く、終わったかどうかを判断できないため。`snpa clean` が、残ったファイルの場所と消し方を表示する

## 実装の分け方

| PR | 内容 | 確認 |
|---|---|---|
| 1（実装済み） | `status`、`doctor` の 2 項目 | フィクスチャの `status.*.json` の表示、壊れたファイル、制御文字、古い heartbeat |
| 2（実装済み） | 契約の `issue.id` を任意に。コミットと PR の文面 | 番号の有無それぞれの文面。`pnpm test:real` |
| 3（実装済み） | `run --spec`、実行中の表示 | 実際の git（ローカルの bare リポジトリ）と偽の GitHub API で、具体例 1〜6 |


## GitHub での確認
2026-12-27 に、github.com の試験用リポジトリ（非公開）で、本物の Claude（`claude-sonnet-5-6`）を使って通した。題材は、小さな関数を 1 つ追加する、未コミットの指示書。

| 回 | 指示書 | 結果 | 時間 |
|---|---|---|---|
| 1 | 決まっていない点を 1 つ残した | その点だけを質問して `blocked`（40） | 12 秒 |
| 2 | 答えを書き足した | 実装して Draft PR。題名に番号は無く、本文に `Closes` も無い | 36 秒 |
| 3 | 条件を 1 つ足した | 同じ PR に、指示書・テスト・実装のコミットが積まれた | 34 秒 |

- 1 回目の後、人の clone の状態は変わっていなかった
- run のファイルに、本物のトークンは残らなかった。`snpa clean` でコンテナと volume も残らなかった
- 3 回の合計は、API 料金に換算して約 $0.32

**本物では未確認**: `loop_exceeded` と失敗からの続き、人が push した変更の取り込み、`--github` と `--github-api`、`setup` のあるスタック（いずれも、偽の Claude や、フローを差し替えたテストでは確認済み）。

`run --issue` は、2026-12-28 に本物の GitHub と Claude で 1 件通した（[issue-spec.md](issue-spec.md)「確かめたこと」）。質問で止まった後の続きは、本物では未確認。

## 始まる前のエラー

| エラー | 終了コード | 意味 |
|---|---|---|
| `SPEC_INVALID` / `STACK_INVALID` / `NAME_INVALID` | 30 | 引数のファイルや名前が使えない |
| `ISSUE_INVALID` / `REPO_NOT_FOUND` | 30 | issue を指示書にできない、読む権限が無い、または clone の中で実行していない |
| `AUTH_MISSING` / `GITHUB_NOT_CONFIGURED` / `GIT_IDENT_MISSING` | 30 | 認証情報や、GitHub のリポジトリ、コミットする人の名前が決まらない |
| `ORIGIN_MISSING` / `CREDENTIAL_IN_CLONE` / `BASE_MISSING` | 30 | `origin` か、起点のブランチが使えない |
| `BRANCH_EXISTS` / `RUN_MISMATCH` / `RUN_ACTIVE` | 30 | 別の run と重なる、または実行中 |
| `BRANCH_MISMATCH` / `BRANCH_DIVERGED` / `SPEC_CONFLICT` | 30 | 作業ブランチの状態を人が確かめる必要がある |
| `REPO_UNSUPPORTED` / `REQUEST_INVALID` | 30 | 扱えないリポジトリ、または前回の記録が壊れている |
| `CLONE_FAILED` / `FETCH_FAILED` / `ISSUE_FETCH_FAILED` | 10 | 通信などで取得できない |
