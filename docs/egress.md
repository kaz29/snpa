# 外向きの通信の制限

作業用コンテナから外への通信を、スタックで許可した宛先だけに絞る設計（#49、D32）。
コンテナ全体の構成は [container.md](container.md)、Claude の API への中継は [impl-loop.md](impl-loop.md)「認証情報の中継」。

> **状態**: 実装済み。

## 要点
1. 作業用コンテナは、**外に出る経路の無いネットワーク**に置く。外、ホスト、LAN のどこにも直接は届かない
2. 出口は 2 つだけ。Claude の API への**中継**と、許可した宛先に HTTPS でつなぐ**出口コンテナ**
3. 許可する宛先は `stack.yaml` の `allowHosts` に書く。**書き忘れると失敗するが、断った宛先と直し方がログとエラーに出る**

## 構成

```mermaid
flowchart LR
  subgraph Int["snpa-net-…（外に出られない）"]
    W["作業用コンテナ<br/>Claude、Bash、setup、テスト"]
  end
  P["中継用コンテナ<br/>claude-proxy<br/>（本物の認証情報）"]
  E["出口コンテナ<br/>egress-proxy<br/>（認証情報なし）"]
  W -- "Claude の API" --> P --> A["api.anthropic.com"]
  W -- "HTTPS_PROXY" --> E -- "allowHosts にある" --> R["registry.npmjs.org など"]
  E -. "無い → 403 と記録" .-x X["その他の宛先"]
  W -. "経路が無い" .-x H["外、ホスト、LAN、外部の DNS"]
```

| | 作り |
|---|---|
| 作業用コンテナのネットワーク | `--internal` に加えて `gateway_mode=isolated`（IPv4 と IPv6）。`--internal` だけだと、Linux ではホスト側のアドレスを通してホストのサービスに届きうる。Docker 28.0 以上が必要で、古ければ `DOCKER_UNSUPPORTED` で止める |
| 名前解決 | このネットワークでは、外の名前は調べられない。調べる名前にデータを載せて送り出すこともできない |
| 権限 | コンテナに権限を足さないので、中から制限を外せない |
| 出口コンテナ | `src/egress-server.mjs`。HTTP プロキシの `CONNECT` だけを受け、許可した名前の 443 番につなぐ。暗号は解かない |
| 許可した名前の宛先 | 名前を調べた結果がホスト、LAN、Docker 内部などのアドレスなら、つながない |
| 待ち受け | 中継と出口は、外側では Docker 標準の `bridge` を共用する。そこにいる無関係のコンテナから使われないよう、内側のアドレスだけで待ち受ける |

外側のネットワークを run ごとに作らないのは、Docker のアドレスの枠を使い切るため。既定では 30 個ほどで、ほかのプロジェクトとも分け合う。

## 方式の比較

| 案 | 判断 | 理由 |
|---|---|---|
| **外に出られないネットワークと、許可リスト付きのプロキシ** | **採用** | 権限を足さず、名前で許可できる。プロキシを使わないプログラムは、迂回ではなく失敗になる |
| コンテナ内のファイアウォール | 不採用 | `NET_ADMIN` の権限が要り、中の AI に外されないかを確かめ続けることになる。IP アドレスで許可するので、CDN にある宛先に合わない |
| 環境変数でプロキシを指定するだけ | 不採用 | 無視すれば直接つながる |

`setup` と Claude の実行で、宛先は分けない。Claude も依存を追加するので、`setup` と同じ宛先が要る。

## 設定

```yaml
allowHosts:
  - registry.npmjs.org
```

- 書けるのはホスト名だけ。URL、ポート、IP アドレス、`*` は使えない。省略すると、Claude の API 以外には通信できない
- Claude の API は書かなくてよい
- 作業用コンテナには `HTTP_PROXY`、`HTTPS_PROXY`、`NO_PROXY`（大文字と小文字）を渡す。スタックの `env` では変えられない。`localhost` と、スタックの `services` に書いたサービスへの通信は、出口を通らない
- `NODE_USE_ENV_PROXY=1` も渡す。Node.js の `fetch` と corepack は、これが無いと出口を使わない。node を起動するたびに警告が stderr に出るので、`stacks/node-pnpm` では `NODE_OPTIONS` で消している。この変数は `env` で変えられる

### 宛先が足りないとき

```mermaid
flowchart LR
  C["setup やテスト"] --> E["出口コンテナ"] -- "403" --> C
  E -- "断った宛先" --> L["CLI"]
  L --> W["警告のログ<br/>（宛先ごとに 1 回）"]
  L --> F["失敗したコマンドの出力の末尾<br/>SETUP_FAILED などにも入る"]
```

例: `許可していない宛先への通信を断りました: github.com:443（必要なら、stack.yaml の allowHosts に足してください。…）`

`extends` で継承しているスタックでは、`allowHosts` を書くと継承元の宛先が置き換わる。足すときは、継承元の宛先も書き写す（[cli-spec.md](cli-spec.md)「継承」）。

実装中の Claude には、使える宛先を `allowHosts` として渡し、足りなければ不明点として挙げさせる。

プロキシの環境変数を見ないプログラムは、名前解決の失敗（`EAI_AGAIN`、`Could not resolve host` など）になり、断った記録は残らない。そのプログラムの設定で `http://egress-proxy:8080` を指定する。

## 残るリスク
- **許可した宛先を通した持ち出しは防げない**。たとえば npm のレジストリには、攻撃者のトークンでパッケージを公開する形でコードを送れる。宛先は必要な分だけにする
- `php-composer` では、パッケージの本体が GitHub にあるので `api.github.com` と `codeload.github.com` を許可している。任意の公開リポジトリの内容を取得できる
- 出口が見るのは `CONNECT` の名前だけ。同じ CDN にある別のサイトに、許可した名前を使ってつなげる場合がある
- 中継を通して、Claude の API にはコードが送られる（もともとの使い方）
- 社内のレジストリなど、LAN にある宛先は許可できない
- 派生イメージの作成とイメージの取得はホストの Docker が行うので、制限の対象外

## 確かめたこと（2026-12-27、Docker 29.5.2、macOS）

| 内容 | 結果 |
|---|---|
| 制限の前: コンテナからホストのサービス（`host.docker.internal`） | 届いていた |
| 制限の後: 外の IP アドレス、ホスト、LAN、外部の名前解決 | どれも届かない |
| `stacks/node-pnpm` で corepack、`pnpm install`、`pnpm add` | 通る |
| 許可していない宛先への curl、git、Node.js の `fetch` | 断られ、宛先が記録される |
| Claude CLI 2.1.358 から、中継を通した本物の API | 届く（仮のトークンなので 401） |
| 本物の Claude（`claude-sonnet-5-6`）と GitHub での `snpa run --spec`。npm パッケージを 1 つ追加する指示書 | 約 54 秒で Draft PR まで成功。断られた通信は 0 件。API 料金に換算して約 $0.15 |
| 本物の Claude（`claude-sonnet-5-6`）と GitHub での `snpa run --spec --stack php-composer`。Composer のパッケージを 1 つ追加する指示書 | 約 1 分で Draft PR まで成功。断られた通信は 0 件。API 料金に換算して約 $0.26 |

npm の run には、`stacks/node-pnpm` をもとに、`package.json` の無いリポジトリから始められるようにした一時的なスタックを使った。許可した宛先は `registry.npmjs.org` だけ。Linux では、CI のテストが通ることを確かめた（偽の Claude を使用）。
