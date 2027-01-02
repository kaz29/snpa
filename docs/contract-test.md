# 契約適合テスト（e2e を実 CLI で通す）

オーケストレーターの e2e（`packages/orchestrator/test/e2e.test.ts`）を、偽 sandbox（`scripts/fake-sandbox.ts`）だけでなく実 CLI（`snpa`）でも通すための設計（#20）。M2 の受け入れ基準。
契約は [contract.md](contract.md)、CLI は [cli-spec.md](cli-spec.md)。

> **状態: 実装済み（#20）**。先に試作で確かめた結果は、下記「試作で確かめたこと」。

## 要点
1. **本物の `bin/snpa.mjs` を、テスト用の口を足さずに動かす**。偽物にするのは Claude と GitHub API だけ
2. **偽の Claude は、スタックのイメージから入れる**。派生イメージを作る処理も本番のコードを通る
3. **シナリオの切り替えは、今と同じ issue タイトルの `[...]`**。タイトルは Claude への入力に含まれるので、偽の Claude がそのまま読める
4. **CLI 自体が落ちる・固まる場面は、テストがプロセスにシグナルを送って起こす**
5. **テスト本体は 1 つ**。偽 sandbox と実 CLI の両方で同じ 21 件を動かし、食い違いに気づけるようにする

## 全体像

```mermaid
flowchart LR
  T["e2e のテスト 21 件<br/>（本体は共通）"] --> O["オーケストレーター<br/>実 git・偽トラッカー"]
  O -- "sandbox.cli" --> F["偽 sandbox<br/>（今のまま）"]
  O -- "sandbox.cli" --> A["本物の snpa"]
  subgraph D["本物の Docker"]
    W["作業用コンテナ<br/><b>偽の claude</b>"]
    P["中継用・出口コンテナ<br/>（起動だけ。通信は来ない）"]
  end
  A --> W
  A --> P
  A -- "push" --> R["ローカルの bare リポジトリ"]
  A -- "PR 作成" --> G["<b>偽の GitHub API</b>"]
```

太字だけが偽物。Claude の API には接続しないので、料金はかからない。

## 偽の Claude の入れ方

派生イメージは、スタックのイメージの中の `curl` と `bash` で公式のインストーラーを動かして作る（`src/image.ts`）。テスト用のスタックのイメージに、偽の `curl` と `bash` を入れておく。

```mermaid
flowchart LR
  B["テスト用イメージ<br/>node:22.24.0-alpine<br/>＋ 偽の curl / bash<br/>＋ 偽の claude"] -- "本番の Dockerfile<br/>（変更なし）" --> C["偽の bash が<br/>claude を置く"] --> I["派生イメージ<br/>/usr/local/bin/claude"]
```

元のイメージは中継用・出口と同じなので、新しい取得は増えない。

| 案 | 本番のコードをどこまで通るか | 判断 |
|---|---|---|
| **A. スタックのイメージに仕込む** | `bin/snpa.mjs` から全部 | **採用** |
| B. テスト用の入口から `main()` を呼び、イメージの用意を差し替える | 入口と派生イメージを通らない | 不採用。「実 CLI で通す」にならない |
| C. 環境変数などで差し替えられるようにする | ほぼ全部 | 不採用。本番の CLI に、Claude を偽物にできる口が残る |
| D. 本物の Claude CLI と、偽の Messages API | 全部 | 不採用。中継の接続先を変える口が要り、CI で毎回 CLI を取得する。`CLAUDE_VERSION` を上げるときの手動の確認に使う |
| E. 本物の Claude | 全部 | 不採用。料金がかかり、結果も毎回変わる |

## シナリオの再現

偽の Claude は Node.js のスクリプトで、標準入力の JSON からタイトル、フェーズ、`loop`、`resolutions` を見て答えを決める。指定が無ければ、ファイルを 1 つ書いて承認する。

| シナリオ | 偽 sandbox | 実 CLI での起こし方 |
|---|---|---|
| `ok` | 成功を書く | 既定の動作 |
| `loop` | `loop_exceeded` を書く | レビューが毎回 `must` を 1 件返す |
| `blocked` | 回答が無ければ `blocked` | 仕様分析が、`resolutions` が空なら不明点を返す |
| `loop_blocked` | `loop.current` = 3 で `blocked` | ループ 1、2 は `must`、ループ 3 の `test_impl` で不明点を返す。回答があれば承認する |
| `flaky` | 1 回目は再試行可の失敗 | 1 回目の起動だけ 529（混雑）を返す。回数は `HOME` に残す（run ごとの volume なので、再試行でも残る） |
| `fatal` | 終了コード 30、`retryable: false` | 401 を返す |
| `crash` | 最終状態を書かずに落ちる | Claude が 10 秒待つ間に、テストが CLI に **SIGKILL** を送る |
| `loop_crash` | 3 周目、次は起動直後に落ちる | 1 回目はループ 3 に入ったとき、2 回目は `run_started` の直後に **SIGKILL** |
| `stall`（無応答） | 何も書かずに居座る | Claude が待ち続け、テストが CLI に **SIGSTOP** を送る |
| `hang`（再起動復旧） | `stall` と同じ | Claude が待ち続けるだけ。CLI は SIGTERM に応じて `cancelled` で終わる |

無応答に SIGSTOP が要るのは、Claude が止まっていても、CLI は heartbeat を書き続けるため（正しい動作）。

シグナルは、テスト側の見張りが `status.json` と `events.jsonl` で時機を見て、`sandbox.pid` のプロセスに送る。偽 sandbox のときは何もしない。

### 結果が変わるもの
同じにできない 2 件は、無理に合わせず、理由を書いて分ける。

| テスト | 偽 sandbox | 実 CLI | 扱い |
|---|---|---|---|
| 指示書がリンクで外を指す（K9） | 指示書を読まないので `ai:blocked`。回答の反映でオーケストレーターが拒む | CLI が先に気づき、`SPEC_INVALID` で `ai:failed` | 期待するラベルと停止の種類を分ける。「外の内容が漏れず、変わらない」は両方で確かめる |
| 終了コード 10 でも `retryable: false` なら再試行しない（K4） | 食い違いを作れる | 終了コードと `retryable` を必ずそろえるので、作れない | 「再試行しない失敗は 1 回で `ai:failed`」（`fatal`）を両方で確かめる。食い違い（`fatal10`）は偽 sandbox だけの 1 件に分ける |

`blocked_empty` のような契約違反も、実 CLI では作れない。**偽 sandbox は残す**。Docker 無しで速く動き、契約を守らない CLI への備えも確かめられる。

## テストの構成

```
packages/orchestrator/test/
  e2e-cases.ts        21 件の本体。defineE2e(target) として両方から使う
  e2e.test.ts         偽 sandbox で動かす（pnpm test）
  targets.ts          相手ごとの違いの型と、偽 sandbox の定義。出力が契約どおりかの確認
  real/
    e2e.test.ts       実 CLI で動かす（pnpm test:real）。clean の確認
    target.ts         実 CLI の定義（起動コマンド、シグナルを送る見張り、後始末）
    fake-claude/      テスト用イメージ（Dockerfile、claude.mjs、偽の curl / bash）
```

`human-loop` / `recovery` / `clean` / `shutdown` の e2e は、オーケストレーターの内部で故障を起こすテストなので、偽 sandbox のままにする。

テスト本体の変更は、偽 sandbox に固有の確認を置き換えるものだけ:

| 今 | 変更後 |
|---|---|
| 起動回数を `attempt.txt` で数える | `events.jsonl` の `run_started` で数える（契約の範囲で分かる） |
| PR の URL が `example.test/pull/1` | `status.json` の `pr.url` がコメントに載っている |
| `apiBase` が `https://api.github.com` | 設定の値が渡っている（実 CLI では偽の API） |
| `killGraceMs` 500、`stallTimeoutMs` 1,500 | 実 CLI では 10,000 と 6,000。後始末に最大 8 秒かかり、コンテナの用意中は何も書かないため |

### 両方に足す確認
各テストの終わりに、出力が契約どおりかを確かめる。偽 sandbox が契約からずれたときにも気づける。

- `status.json` がスキーマに合い、終了していれば `state` と `exitCode` が対応している
- `events.jsonl` に不正な行が無く、`seq` が起動をまたいで連番になっている
- `out/` に、渡したトークンの値が無い（トークンを使う実 CLI だけ）

### 実 CLI だけの確認
`sandbox.cli` のもう 1 つの呼び出し `clean` を 1 件足す。issue を閉じると、オーケストレーター経由で run のコンテナと専用 volume が消え、共通キャッシュは残る。

### 安全と後始末
- 認証情報は必ずダミーで上書きし、本物の環境変数を引き継がない。`apiBase` は偽の API に固定し、違えば始めない
- 後始末は `snpa clean` に頼らない。強制終了から 2 分間は「実行中」とみなして消さないため。`snpa.output-dir` のラベルが、そのテストの出力先と一致するものだけを消す
- スタック名をプロセスごとに変える（`snpa-e2e-<pid>`）。共通キャッシュとイメージの名前に入るので、そのテストが作ったものだけを消せる

## 動かす場所

| | `pnpm test` | `pnpm test:real` |
|---|---|---|
| 対象 | 今までどおり | 実 CLI の e2e |
| CI | 「テスト」の job（sandbox を 4 つ、orchestrator を 2 つ、その他を 1 つ） | **別の job**（PR と main で毎回）。ソースと配布物の 2 通り |
| Docker が無いとき | 省く（今までどおり） | 手元では省き、CI では失敗にする |

job を分けるのは、コンテナのテストどうしが同じマシンで競合しないようにするため。`pnpm -r test` は各パッケージを並列に動かすので、混ぜると時間切れによる不安定な失敗が増えやすい。

`pnpm test` も、CI では job に分ける（#233）。1 台のマシンで流す量が、PR を待つ時間を決めるため。`--test-shard` で、sandbox はファイルを 4 台に、orchestrator は 2 台に振り分ける。振り分けは名前順に 1 つずつなので、ファイルを足したり名前を変えたりすると、組み合わせが変わる。長いテストファイルは内容のまとまりで分け、偏らないようにする。`main` のルールが求める `typecheck / test` は、分けた job の結果をまとめる job で、1 つでも失敗、中断、省略になれば失敗する。

`pnpm test:stacks` も、CI では「スタック」の job を「php」「Prisma」「同梱・サービス」の 3 つに分ける（#251）。`main` のルールが求める `同梱のスタック` は、同じようにその結果をまとめる job。サンプルのスタックのテストを別のファイルに足すと、「同梱・サービス」で動く。

### 配布物で動かす
`SNPA_CLI` に入口の絶対パスを指定すると、相手をその CLI に替えられる。`pnpm test:real:package` は、配布物を作ってリポジトリの外に `npm install -g` と同じ形で入れ、それを相手に動かす。まとめ忘れたファイルや、リポジトリの中でしか見つからないものに気づける（D14）。

Docker の要らない確認は `pnpm test:package` に分けた。入っているファイルの一覧、依存、`snpa` コマンドのテスト、`snpa start` の終了と再起動を確かめる。

## 先に直したもの
`sandbox.cli` に `--stacks-dir` を含めると、片付けが必ず失敗していた（試作で判明、#68 で修正）。オーケストレーターは `sandbox.cli` の後ろに `run` や `clean` を足すが、`snpa clean` は `--stacks-dir` を usage エラーにしていた。`run` は動くので気づきにくく、閉じた issue の volume が残り続ける。

→ `clean` は `--stacks-dir` を受け取り、使わずに無視する。スタックの場所を変えて使う人にも必要な修正で、このテストもこの指定を使う。

## 試作で確かめたこと
2026-12-27 に、CLI を変更せず、手元の Docker（macOS）で確認した。

| 確認 | 結果 |
|---|---|
| `ok` / `loop` / `blocked` → 回答 / `flaky` | 期待どおりのラベル。1 件 4〜9 秒 |
| SIGKILL → 再試行 | 残ったコンテナを片付け、同じループからやり直して `ai:review`。`seq` も連番 |
| SIGSTOP → 無応答の検知 | `ai:failed` |
| 401 | 1 回で `ai:failed` |
| 停止 → 再起動 | `cancelled` で終わり、再起動後に `ai:review` |
| リンクの指示書 | `ai:failed`。外の内容は `cli.log` と `status.json` に出ない |

## 実装後の確認
2026-12-27 に、手元（macOS）で 22 件（共通の 21 件と `clean`）が通った。単独では約 1 分。負荷をかけるため 2 つ同時に動かしても、それぞれ約 95 秒で全件通った。

## このテストで分からないこと
- 本物の Claude の判断と、本物の Claude CLI の引数や出力の形
- 公式のインストーラーでの CLI の取得と、中継を通した API への接続
- 本物の GitHub への push と PR の作成

これらは手動で確認済みのもの（[finalize.md](finalize.md)「GitHub での確認」、[impl-loop.md](impl-loop.md)「本物の Claude での確認」）に頼る。

## 実装の分け方

| PR | 内容 | 確認 |
|---|---|---|
| 1 | `clean` が `--stacks-dir` を受け取る | 引数のテスト |
| 2 | テスト本体の切り出し、起動回数の数え方、契約どおりかの確認 | 偽 sandbox で 21 件が今までどおり通る |
| 3 | 偽の Claude、見張り、`test:real`、CI の job、`clean` の確認 | 実 CLI で 21 件と `clean` が通る。CI で繰り返し動かし、不安定でないことを見る |
