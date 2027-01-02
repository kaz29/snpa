# クラウドで動かす・複数のリポジトリを扱う（設計案）

orchestrator は手元のマシンに置いたまま、sandbox だけをクラウドで並列に動かし、マイクロサービスのように複数のリポジトリに分かれたサービスを扱うための方針。
今の構成は [architecture.md](architecture.md)、コンテナと通信の制限は [container.md](container.md) と [egress.md](egress.md)。

> **状態**: 案。「段階 1. 並べる」のほかは、何も実装していない。orchestrator を手元に置くことだけは決めた（2026-12-30、#203）。Azure の仕様は 2026-12-29、GitHub の仕様は 2026-12-30 に公式の資料を読んで確かめたもので、**実機では未確認**。基盤は「実機での確認」の結果で決め、決めたら `docs/decisions/` に理由を書く。

## 要点
1. 目的は、**手元のマシンの性能に縛られずに、同時に多くの run を動かす**こと。`snpa start`、`runs/`、`snpa reply` は手元のまま変えない
2. 第一候補は **Azure Container Apps（ACA）Sandboxes**。run ごとに microVM を 1 つ作り、その中で今の sandbox CLI と Docker をそのまま動かす
3. microVM の中で Docker が動くかは、資料では断定できない。**動かなければ、大きめの VM に SSH でつないで動かす**
4. 複数のリポジトリは、**1 run = 1 リポジトリ = 1 PR のまま**、issue の依存関係でつなぐ
5. 認証情報の隔離、`.git` の保護、通信の制限（D11、D21、D25、D32）は緩めない

## 実行基盤

### 比較
sandbox を動かす場所の比較。どの案でも orchestrator は手元に置く。

| 案 | 判断 | 理由 |
|---|---|---|
| **ACA Sandboxes の中で、sandbox CLI と Docker を動かす** | **第一候補** | 隔離の仕組みを作り直さずに済む。run が microVM ごとに分かれるので、並列数が 1 台の大きさに縛られず、ほかの run も巻き込まない |
| VM に SSH でつなぎ、sandbox CLI と Docker を動かす | 代替 | 中の構成は今のまま動く見込み。並列数は VM の大きさで決まる。OS の更新と、待機中の費用がかかる |
| 通常の ACA（App / Job）だけで動かす | 不採用 | 特権コンテナを使えない。snpa に要る Docker 28.0 以上を、中で動かせない |
| Docker の代わりに、ACA Sandboxes の API を使う | 見送り | 下記 |
| GitHub Actions の runner | 見送り | 下記 |
| Copilot の cloud sandbox | 見送り | 下記 |

Docker を API に置き換えない理由は次のとおり。

| 今の仕組み | ACA Sandboxes の機能だけで作る場合 |
|---|---|
| 中継の本文の検査（[egress.md](egress.md)） | 出口の規則は宛先、パス、メソッドなどで判定する。本文を見る機能は資料に無い |
| `allowHosts` 以外は経路ごと無い（D32） | 宛先ごとに断れるが、HTTP 以外の TCP、UDP、DNS をどう扱うかは資料に無い |
| `services` の DB に TCP でつなぐ（D38） | sandbox どうしの TCP 通信は資料に無い |

### GitHub のサービスを見送る理由
**Actions の runner** では、Docker と通信の制限が動く（このリポジトリの CI が、偽の Claude で実際に動かしている）。見送るのは、その外側に作るものが多いため。

- 対象リポジトリごとに、workflow の追加と、Claude の認証などの secrets の登録が要る
- 外から job の中に直接入る方法が用意されていない。`work/` の受け渡しと、実行中の状態の書き戻しを、別に作ることになる
- 取り消すと、SIGINT から約 10 秒で強制終了される。中断した run は push しないので、コミットを退避する仕組みが要る
- 1 つの job は 6 時間まで

ACA Sandboxes も VM も使えないときに見直す。

**Copilot の cloud sandbox** は、Copilot のセッションのための環境。

- セッションはプログラム（Copilot SDK）からも始められるが、AI を介さずに `snpa run` のようなコマンドを動かす方法は、資料に見つからない。Docker を使えるかも書かれていない
- firewall が効くのは、Bash ツールから起動したものなど一部のプロセスだけ。D32 の代わりにならない

### ACA Sandboxes について分かったこと

| 項目 | 資料の内容 |
|---|---|
| 隔離 | 1 つごとに microVM。独自のカーネルを持つ |
| Docker | 動くとは明記されていない。用意されたイメージ `azure-dev` の道具の一覧に Docker がある |
| 大きさ | 最大 16 コア、メモリ 32 GiB、ディスク 320 GiB |
| 同時に作れる数 | 未確認 |
| リージョン | 東日本と西日本がある |
| 自動停止 | 既定は 300 秒の無操作。変更できる。長いコマンドの実行中を操作とみなすかは、はっきりしない |
| 実行時間の上限 | 記載なし |
| 提供の段階 | 専用サイトでは GA。SDK などにはプレビュー版の表記が残る。SLA の記載は見つからない |
| 操作 | CLI のほか、TypeScript の SDK（`@azure/containerapps-sandbox`）がある |

## 第一候補の構成

```mermaid
flowchart LR
  GH["GitHub<br/>issue / ブランチ / PR"]
  subgraph Local["手元のマシン"]
    O["orchestrator<br/>（snpa start）"]
    R[("runs/")]
    H["snpa reply"]
    L1["ラッパー（issue-1）"]
    L2["ラッパー（issue-2）"]
  end
  subgraph VM1["ACA Sandbox（issue-1 の microVM）"]
    S["sandbox CLI"]
    subgraph D["Docker（今と同じ）"]
      W["作業用コンテナ"]
      P["中継 / 出口"]
      V["DB など"]
    end
  end
  VM2["ACA Sandbox（issue-2 の microVM）<br/>中は同じ"]
  O -- "ポーリング、ラベル" --> GH
  O --- R
  H --- R
  O -- "sandbox.cli として起動" --> L1
  O --> L2
  L1 -- "work/ と request.json" --> S
  S -- "status.json / events.jsonl、コミット" --> L1
  L2 <--> VM2
  S --> D
  S -- "push、Draft PR" --> GH
```

手元に残るのは、run ごとの軽いラッパーだけ。並列数は設定の `concurrency` で決める。

認証情報は、今のホストにあたる **microVM の中の、作業用コンテナの外**に置く。AI の書いたコードから見える範囲は、今と変わらない。

orchestrator と sandbox は CLI とファイルだけでつながっている（D3）。`sandbox.cli` に書くコマンドをラッパーに差し替えれば、orchestrator の変更を小さくできる。

### ラッパーの役割

| 場面 | すること |
|---|---|
| `run --request` | microVM を用意し、`work/` と `out/`、下記のスタックの定義と環境変数を送って、中で `snpa run --request` を動かす。終了コードをそのまま返す |
| 実行中 | `status.json` と `events.jsonl` を書き戻す。止まると、orchestrator が無応答とみなす（既定 5 分） |
| SIGTERM | 中の `snpa` に伝え、終わるのを待つ。`killGraceMs`（既定 10 秒）で足りるかを確かめる |
| 終了 | `out/` と、`work/` のコミットを書き戻す |
| `clean --output-dir` | microVM を消す。orchestrator は 60 秒で打ち切る |
| `doctor` | `snpa start --check` から呼ばれる。Azure の権限も点検する |

VM にする場合も、役割は同じ。microVM の用意と削除の代わりに、VM の上に run ごとのディレクトリを作り、終わったら消す。

特に気をつけること:

- **送るものを絞る**。スタックは、その run が使うものの定義だけを送る（`~/.snpa/stacks` を丸ごと送らない）。スタックのための環境変数は、その定義の `registries` と `composerAuth` に名前のあるものだけにする。ほかに送る認証情報は、Claude の認証と、push と PR に使う GitHub のトークン（下記「そのほかに決めること」）だけで、手元の環境変数を丸ごとは渡さない。足りないと、microVM の中の run は `STACK_INVALID` や `REGISTRY_TOKEN_MISSING`、`COMPOSER_AUTH_MISSING` で止まる
- **コミットを失わない**。中断した run は push しない（[container.md](container.md)「実行の流れ」）。microVM を先に消すと、そのコミットは失われる。書き戻せたことを確かめてから消す
- **残った run を止める**。ラッパーが SIGKILL されても、microVM の中の run は動き続ける。orchestrator が止められるのは手元のプロセスだけなので、ラッパーは起動のたびに、同じ run の残りを止め、コミットを書き戻してから始める
- **パスをそろえる**。`request.json` には絶対パスが入り、コンテナや volume の名前も `outputDir` から作る（D22）。microVM の中でも、手元と同じ絶対パスに置く

### 手元のスリープや回線の切断
手元との通信が切れても、microVM の中の run は続く。困るのは、戻ったとき。

```mermaid
sequenceDiagram
  participant O as orchestrator（手元）
  participant L as ラッパー（手元）
  participant S as microVM の run
  S->>L: 状態を書き戻す
  Note over O,L: スリープ、または回線の切断
  S->>S: 実装を続ける
  Note over O,L: 復帰
  O->>O: 状態のファイルが 5 分以上古い
  O->>L: 無応答とみなして SIGTERM
```

復帰の直後に、ラッパーがつなぎ直すより早く止められるおそれがある。スリープを挟まない切断でも、5 分を過ぎれば同じことが起きる。止められた run は再試行になるが、そのとき進めていたループはやり直しになり、続くと `maxRetries` を使い切る。

ラッパーがつながっていないことを隠すと、本当に止まった run を見つけられなくなる。`stallTimeoutMs` を延ばすだけで足りるか、orchestrator がスリープからの復帰を見分けるかを、実機での確認の後に決める。それまでは、run の間は手元のマシンをスリープさせない。

### そのほかに決めること

| 項目 | 方針 |
|---|---|
| push の認証 | 今は手元の git の設定（SSH の鍵など）を使う（[finalize.md](finalize.md)「push」）。microVM には無いので、対象リポジトリだけに絞ったトークンを、作業用コンテナの外の git に渡す。手元の SSH の鍵は送らない。clone の URL には埋め込まない（`CREDENTIAL_IN_CLONE` で止まる） |
| GitHub のトークン | 当面は fine-grained PAT。複数のリポジトリでは、GitHub App も候補。トークンは 1 時間で切れるので、run の途中で更新する仕組みが要る。今は起動時の環境変数だけを使う |
| Claude の認証と利用枠 | 並列を増やすと、サブスクリプションの利用枠を早く使い切り、次の上限になりうる。API キーなら従量課金になる。チームで使うなら API キーにし、サブスクリプションのトークンは使い回さない（[container.md](container.md)「Claude の認証」） |
| 消し忘れの費用 | 手元が落ちたままだと、microVM が残り続ける。使われていないものを見つけて消す方法と、費用の上限を決める |
| イメージとキャッシュ | microVM が空だと、毎回イメージと依存を取得する。取得済みのディスクイメージから始める案がある。共通キャッシュを run の間で共有するかは、改ざんのリスク（D17）と合わせて決める |
| microVM から外への通信 | sandbox CLI の通信も、Azure の出口の規則で絞れる。今の制限の代わりではなく、重ねて使う |

停止への回答は、手元の `runs/` に `snpa reply` で行う。「`runs/` に入れる人だけが答える」（D8）は変わらない。

## 実機での確認

実装の前に、手動で確かめる。Claude は偽物を使うので、利用枠は使わない。Azure の費用はかかるので、終わったら sandbox group ごと消す。

| # | 確かめること | 合格の条件 |
|---|---|---|
| 1 | Docker | root でないユーザーから、Docker 28.0 以上を使える |
| 2 | 通信の制限 | `gateway_mode=isolated` のネットワークを作れて、中のコンテナから外、microVM、Azure の内部のアドレス（`169.254.169.254` を含む）に届かない |
| 3 | snpa 全体 | リポジトリの clone で `pnpm test:real` が通る |
| 4 | 長い実行 | 30 分間、出力の無いコマンドが止まらずに終わり、終了コードを取れる |
| 5 | 停止と再開 | 実行中に microVM を止めて再開した後、同じ `request.json` で続きから動く |
| 6 | 並列 | 同時に 5 つの microVM で run を動かせる。同時に作れる数の上限も記録する |
| 7 | 時間と費用 | 起動から `setup` の終わりまでの時間と、1 run あたりの費用を記録する |

ラッパーを作ったら、次も確かめる。

| # | 確かめること | 合格の条件 |
|---|---|---|
| 8 | 回線の切断 | 手元の通信を 10 分切って戻しても、コミットを失わず、run が完了まで進む |
| 9 | ラッパーの強制終了 | 実行中に SIGKILL した後、次の起動で microVM の残りを止め、コミットを引き継いで続けられる |

```mermaid
flowchart TB
  A["1〜3 を確かめる"] --> B{"すべて合格？"}
  B -- いいえ --> V["VM に SSH でつなぐ"]
  B -- はい --> C["4〜7 を確かめる"]
  C --> D{"4〜6 も合格？"}
  D -- "いいえ（設定でも避けられない）" --> V
  D -- はい --> E["ACA 用のラッパーを作り、<br/>1 つのリポジトリで 8、9 を確かめる"]
```

2 が通らないときに、制限を緩めて続けることはしない。VM でも、2、3 と 6〜9 にあたることを確かめる。

## 複数のリポジトリ

### 原則: 1 run = 1 リポジトリ = 1 PR
1 つの run で複数のリポジトリを変更する案は採らない。

- 複数の PR を同時にマージする方法が無い。どの順でマージしても壊れないように、互換性を保つ変更に分ける必要は残る
- 途中で落ちたときの再開、レビュー、push の権限が、リポジトリの数だけ複雑になる
- 契約（`request.json`）は、1 つのブランチと 1 つの PR を前提にしている

### 段階

| 段階 | できること | 必要な変更 |
|---|---|---|
| 1. 並べる | 各リポジトリの issue を、別々に処理する | 実装済み。`snpa start --all` で、まとめて動かし、合計の上限を `--max-runs` で抑える（[orchestrator.md](orchestrator.md)「複数のプロジェクト」） |
| 2. 順序をつなぐ | 別のリポジトリの issue が閉じるまで待つ | `blocked by <owner>/<repo>#N` を読む。今は同じリポジトリの `#N` だけ。相手の issue を読む権限も要る |
| 3. 参照する | ほかのサービスの API 定義やコードを読んで実装する | 人が設定したリポジトリを、コミットを固定し、読み取り専用で作業用コンテナに見せる |
| 4. 分ける | 1 つの要求から、各リポジトリの issue の案を作る | AI が案と依存関係を出し、人が承認してから起票する |

1 と 2 を先に行う。3 と 4 は、実案件で必要になってから、それぞれ設計する。

### 例: 注文に「配送希望日」を足す

```mermaid
flowchart LR
  A["api-spec #12<br/>API 定義に項目を足す<br/>（省略可）"] --> B["order-service #34<br/>項目を受け取り、保存する"]
  B --> C["web #56<br/>入力欄を足す"]
```

`order-service #34` の本文に `blocked by your-org/api-spec#12` と書く。人が `api-spec` の PR をマージして #12 が閉じると、#34 に着手する。

待つのは issue が閉じるまでで、デプロイやパッケージの公開までは待たない。それが要るときは、済んでから人が issue を閉じる。

### 安全
- **段階 3 は、情報の漏れる範囲を広げる**。参照先のコードも、`allowHosts` の宛先を通して持ち出されうる（[egress.md](egress.md)「残るリスク」）。Claude の API にも送られる。作る前に、設計を文書にして承認を得る
- 参照先は、issue の本文ではなく、人がマシンに置く設定で決める。issue の作者が、見せるリポジトリを増やせないようにするため
- GitHub のトークンは、run ごとに対象のリポジトリだけに絞る

### サービスをまたぐテスト
相手が 1〜2 個なら、スタックの `services` に相手のイメージを書いて動かせる（[services.md](services.md)）。全体を通すテストは、対象リポジトリの CI か検証環境に任せる。

## 進める順
1. 実機での確認を行い、基盤を決める
2. ラッパーを作り、1 つのリポジトリの run をクラウドで並列に動かす
3. 複数のリポジトリの段階 2 を作る（段階 1 は実装済み）。クラウドに依存しないので、先に手元で始めてもよい

## 未決事項
- Claude の認証に、サブスクリプションと API キーのどちらを使うか（並列数と費用が変わる）
- 同時に動かしたい run の数（VM にする場合の大きさと、費用が変わる）
- 複数のリポジトリで先に要るのは、段階 2 の「順に実装する」か、段階 4 の「1 つの要求から分ける」か
- 確認に使う Azure のサブスクリプションと、費用の上限

## 参考
- https://learn.microsoft.com/en-us/azure/container-apps/containers （特権コンテナの制約）
- https://learn.microsoft.com/en-us/azure/container-apps/sandboxes-overview （ACA Sandboxes の概要）
- https://sandboxes.azure.com/docs/sandboxes （専用の資料。[通信の規則](https://sandboxes.azure.com/docs/sandboxes/sandbox/egress)、[イメージ](https://sandboxes.azure.com/docs/sandboxes/disk-images)、[リージョン](https://sandboxes.azure.com/docs/sandboxes/regions)、[ライフサイクル](https://sandboxes.azure.com/docs/sandboxes/sandbox/lifecycle)）
- https://docs.github.com/en/actions/reference/limits （Actions の job の時間の上限）
- https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-cancellation （Actions の取り消しの猶予）
- https://docs.github.com/en/copilot/concepts/security-governance-and-network-settings/about-cloud-sandboxes （Copilot の cloud sandbox）
- https://docs.github.com/en/copilot/how-tos/copilot-on-github/customize-copilot/customize-the-firewall （Copilot の firewall の対象）
- https://github.com/microsoft/copilot-sdk/blob/main/docs/features/cloud-sessions.md （Copilot SDK からの起動）
