## 背景
#166（多言語対応）のうち、AI の出力の言語と、同梱のスタックを扱う。

AI の質問と回答案には「指示書と同じ言語で書く」と指示しているが、要約とレビューの指摘にも効くかが曖昧。要約はコミットと PR に、指摘は PR に載る。また、同梱のスタックの規約とレビューの観点は日本語だけで、`snpa stacks show` で見る人が読めない。

## 動作
1. `packages/sandbox/src/impl-prompts.ts` の指示で、`summary` と `findings`（`problem`、`suggestion`）も、指示書と同じ言語で書かせる。テスト、実装、レビューのどのフェーズでも同じにする
2. 同梱の `node-pnpm`、`node-npm`、`php-composer` の `conventions.md`、`reviewPoints`、`stack.yaml` のコメントを英語にする。意味は変えない

## 守ること
- 指示は、スタックのプロンプトで変えられない部分（`FRAMES`）に置く
- AI への指示文そのものは、日本語のままにする
- 規約を言語ごとに分けない。実行する環境によって、AI への入力が変わるのを防ぐ
- スタックのコマンド、宛先、環境変数などの設定は変えない

## 受け入れ条件
- [ ] 3 つのフェーズの指示に、要約と、レビューでは指摘も、指示書と同じ言語で書くことが入っている。スタックのプロンプトを差し替えても残る
- [ ] 同梱のスタックの 3 つのファイルの種類に日本語が無く、`snpa stacks validate` が通る
- [ ] 文書に書いた規約やスタックの例が、実際のファイルと食い違わない

## マージの前後に人が確かめること
- 本物の Claude で、英語の指示書の run を 1 回動かし、要約、指摘、質問が英語になること。利用枠を使うので、先に承認を得る

## 対象外
- snpa 自身の表示の英訳
- AI への指示文の英訳


## 確定事項（Issue #175 / 承認: kaz）

### examples-conventions-lang: 同梱スタックの `conventions.md` を英語にすると、`examples/stacks/` の 3 つのサンプル（nestjs-prisma、nextjs-prisma、php-cakephp-postgres）の `conventions.md` が、同梱の規約を日本語の行のまま写しているため食い違います。サンプルの規約はどうしますか。(A) 3 つの `conventions.md` を全文英語にする、(B) 同梱から写した 3 行だけを英語にする、(C) サンプルは日本語のまま変えず、写しを確かめるテストのほうを変える。

`examples/stacks/` の 3 つのサンプル（nestjs-prisma、nextjs-prisma、php-cakephp-postgres）の `conventions.md` も、意味を変えずに全文を英語にする。同梱の規約から写した行は、英語にした同梱の `conventions.md` の行と一字一句同じにする。サンプルの `stack.yaml` のコメントと、レビューの観点（`reviewPoints`）がある場合はそれも英語にする。コマンド、宛先、環境変数などの設定は変えない。

`packages/sandbox/test/examples.test.ts` の、同梱の規約の行がサンプルに含まれることを確かめるテストは残す。日本語の文言を照合している箇所は、同じ内容を確かめる英語の文言に直す。
