# shim 経由で起動した snpa start に、注意を出す

issue #146 の指示書。

## 背景
Volta などの shim は、本物の node を子として起動する。shim の PID に SIGTERM を送っても本物には届かず、オーケストレーターが動き続ける。Ctrl-C は端末が両方に送るので問題ない。困るのは、常駐させて PID で止めるとき。

2026-12-28 に `@snpa/cli` 0.1.0 と macOS で確かめた、2 つの形がある。

| 起動のしかた | 親（shim）のコマンドライン | 子（本物の node）のコマンドライン |
|---|---|---|
| A. shim の `node` | `node /x/snpa.mjs start c.json` | `node /x/snpa.mjs start c.json` |
| B. `volta install` で入れた `snpa` | `/h/.volta/bin/snpa start c.json` | `node /h/.volta/tools/image/packages/@snpa/cli/bin/snpa start c.json` |

今は `packages/sandbox/src/doctor.ts` の `isShim` が A だけを見分け、`snpa doctor` だけが注意を出す。`snpa start` と `snpa start --check` は、どちらの形でも何も言わない。`--check` の中で動く `doctor` は、本物の node から起動されるので気づけない。

## 動作
1. shim の検出を `packages/common` に移し、sandbox と orchestrator の両方で使う。A と B の両方を見分ける
2. `snpa start --check` は、shim 経由なら、点検の結果に「注意」の項目を 1 つ足す。終了コードは変えない（注意だけなら 0）
3. `snpa start` は、shim 経由なら、常駐を始める前に warn のログを 1 回だけ出し、そのまま動く
4. `snpa doctor` の「Node.js」の注意は、B でも出す
5. 3 つの注意は、同じ内容にする
   - 終了の合図（SIGTERM）が届かず、止めても本体が残ること
   - 代わりに使うコマンド: 本物の node の絶対パス（`process.execPath`）、CLI の入口の絶対パス（シンボリックリンクをたどったもの）、`start <config.json>`
6. 本物の node から直接起動したときは、どこにも注意を出さない
7. `ps` が使えないなどで見分けられないときは、注意を出さず、起動も点検も止めない

## 見分け方
- 親のコマンドラインの、コマンドより後ろの引数が、自分に渡された引数と同じで、親が次のどちらかなら shim とみなす
  - A: コマンドの名前が `node` で、スクリプトのパスも同じ
  - B: コマンドの名前が `snpa` で、スクリプトのパスは含まない
- 次は shim ではない: `sh -c "node /x/snpa.mjs start c.json"`、引数の違う別の `node` や `snpa`、`npm exec` / `npx`、`bash start.sh` のようなスクリプト
- 判定は、コマンドラインの文字列を受け取る関数にし、上の例をすべて単体テストで確かめる。既存の `isShim` のテストも移して残す

## テスト
- `snpa start --check` と `snpa start` が注意を出すことを、shim と同じ動きをする偽の親プロセス（同じ引数で子を起動するもの）を使って確かめる。Volta は使わない
- 本物の node から直接起動したときに、何も出ないことも確かめる

## 文書
- `packages/cli/README.md` の「常駐させる」に、`snpa start --check` でも注意が出ることを 1 行で足す

## 対象外
- shim を経由しても合図が届くようにすること、shim 経由の起動を断ること
- sandbox の CLI（`snpa run`）の動作


## 確定事項（Issue #146 / 承認: kaz29）

### doctor-warning-sandbox-cli: `snpa doctor` の shim の注意を、指示書の共通の文（止めても本体が残る。代わりに `<node> <入口> start <config.json>` を使う）に置き換えると、今の「`sandbox.cli` に本物の node の絶対パスを書く」という案内が消えます。設定の `sandbox.cli` に shim の `node` を書いていて、`start --check` の中の doctor がそれを検出する場合は、何を表示しますか？

3 つの注意は、合図（SIGTERM）が届かず本体が残ることと、代わりに使うコマンド（`<node の絶対パス> <入口の絶対パス> start <config.json>`）を、同じ内容で示す。`snpa doctor` の注意にだけ、「設定の `sandbox.cli` に node を書いている場合は、そこにも同じ node と入口の絶対パスを使う。`sandbox.cli` は省略もできる」という案内を足す。

`sandbox.cli` に shim の `node` を書いていて、`snpa start --check` の中の doctor がそれを検出した場合は、この案内を含む doctor の注意を点検の結果に表示する。`start` を本物の node で起動していても表示し、終了コードは変えない。「動作」6 の「本物の node から直接起動したとき」は、`snpa start` と、`sandbox.cli` で起動する CLI の両方が shim を経由しない場合を指す。
