関連: #236（この判定で着手できなかった）、#154（issue の本文を指示書にする）

## 背景
issue の本文に「`<` の直後に英字」の書き方があると、コードの中でも `needs_human` で止まる。CLI の使い方で引数を山括弧で囲んだり、型引数を書いたりしただけで着手できない。#236 は、コード例の中の引数の表記で 2 回止まった。

理由に出るのは最初の 1 行だけなので、そこを直しても次の行で止まる。

`kaz29/snpa` の過去の issue では、32 件がこの判定に当たる。

## 動作
コードの範囲を自分で数えず、GitHub が作った表示結果（`body_html`）で確かめる。**本文で見つけた書き方が、すべてコードとして表示されていれば通す**。1 つでも足りなければ、今と同じく止める。

| 本文 | 今 | 変更後 |
|---|---|---|
| コードの中の、山括弧で囲んだ引数、型引数、PHP の開始タグ | 止まる | 通る |
| コードブロックの中の、参照定義の形 | 止まる | 通る |
| mermaid の中の改行タグ | 止まる | 通る |
| HTML のコメント、折りたたみ、参照定義、脚注 | 止まる | 止まる |
| コードの外の、山括弧で囲んだ引数（画面では消える） | 止まる | 止まる |
| HTML の書き方と、`<` の文字参照（`&lt;` など）の両方がある | 止まる | 止まる |

### 判定
- 探す書き方（`HTML` と `DEFINITION` の正規表現）は変えない。本文の数と、表示結果のコードの中の数を、種類ごとに比べ、同じなら通す
- HTML の書き方は `pre` と `code` の要素の中で数える。参照定義と脚注は `pre` の中だけで数える（文の途中のインラインコードが、取り出すと行頭に見えるため）
- 表示結果は、タグを除き、文字参照を 1 回だけ戻し、見えない文字を除いてから数える。入れ子の `pre` と `code` は 1 回だけ数える
- HTML の書き方と、`<` の文字参照（`&lt`、`&#60`、`&#x3c`。大文字、先頭の 0、`;` の省略も含む）が両方あれば、数を比べずに止める。本文に直接書いた `code` 要素の中では文字参照が `<` に戻り、隠したコメントの数を埋め合わせられるため
- 表示結果が無ければ、決めつけずに次の tick で読み直す。`snpa run --issue` では取得の失敗にする
- 表示結果の `pre` と `code` の対応が取れなければ止める

### 案内
当たった行番号をすべて示し、「引数などの表記はコードに入れる」という直し方を先に書く。コードに入っている行も並ぶことを書き添える。本文の文は、今と同じく載せない。

## 作り方
- `packages/common/src/issue-spec.ts`: `findUnseen` が本文と表示結果を受け取る。HTML の解析に依存は足さない
- `packages/orchestrator/src/adapters/github.ts`: `getIssue` で `Accept: application/vnd.github.full+json` を使い、`body` と `body_html` を 1 回の要求で読む。一覧では読まない
- `packages/orchestrator/src/orchestrator/orchestrator.ts`
  - `checkBody`: 点検済みの本文と、GraphQL で読んだ本文が完全に同じかを見る。違えば次の tick
  - `draftAnswers`: 点検を通らないとき、または表示結果が無いときは、本文を渡さない
- `packages/sandbox/src/issue.ts`: `readIssueSpec` も同じ読み方にする

## 完了の条件
- [ ] 今のテストにある隠した書き方の例が、本物の GitHub の表示結果を渡しても、すべて止まるテストがある。表示結果は Markdown の変換 API で作り、テストのデータとして固定する
- [ ] 上の表の「通る」が通るテストがある
- [ ] 文字参照と `code` 要素による埋め合わせ、インラインコードの参照定義による埋め合わせが止まるテストがある
- [ ] 表示結果が無いと着手せず、次の tick で読み直すテストがある
- [ ] 点検の後に本文が変わったら着手しないテストがある
- [ ] 案内に、当たった行がすべて出て、本文の文は出ないテストがある
- [ ] `docs/issue-spec.md`、`docs/human-cli.md`、`packages/cli/README.md` を合わせ、`docs/decisions/` に決定と残るリスクを書く
- [ ] `packages/cli/package.json` の `version` が公開済みなら上げる

## 残るリスク
- GitHub が表示結果の作り方を変えると、通るはずの本文が止まりうる
- mermaid の `%%` コメントは、図では見えない。`<` を含まないものは今も止めておらず、変更後は `<` を含むものも通る

## 確かめたこと（2026-12-31、本物の GitHub）
- 過去の issue の 32 件で、HTML の書き方の数を比べた。31 件は一致し、通る（#236 は 10 個ずつ）。残る #102 は、コードの外にも書いているので止まる
- 変換 API で、コメント、参照定義、コードブロックの範囲をずらしたコメントは、表示結果に出なかった

## 確かめていないこと
- 今のテストにある細工の例の全部
- `<` の文字参照の書き方が、上の 3 種類で足りるか
- 参照定義と脚注の数の比較
- 変換 API と issue の `body_html` が、細工した本文でも同じ結果になるか
- GitHub Enterprise Server の `body_html`

## 対象外
- コードの外にそのまま書いた表記を通すこと
- mermaid のコメントや、コードブロックの言語名の後の文を止めること


## 確定事項（Issue #256 / 承認: kaz）

### count-offset-bypass: 指示書の判定（件数の比較と、`<` の文字参照があれば停止）では、隠したコメントを通せる書き方が残るようです。本文に直接書いた `code` / `pre` 要素への対策を、どこまで足しますか？

本文に `HTML` または `DEFINITION` の書き方が見つかり、かつ本文に `<pre` または `<code` の文字列（大文字と小文字は区別しない）があれば、数を比べずに止める。これらの文字列がコードの中にあっても止める。`<` の文字参照があれば止める判定は、そのまま残す。

見えない文字の除去は、本文と表示結果の両方に同じ処理をしてから数える。

案内では、この理由で止めたことが分かるようにし、`pre` / `code` のタグを直接書かず、Markdown のコード記法を使うよう示す。

テストには、次の形で隠したコメントや参照定義の数を埋め合わせる例を加え、すべて止まることを確かめる。
- 直接書いた `code` の中の、英字の文字参照（`<&#97;`）
- 直接書いた `code` の中の、`<<!---->a` と `<**a**>`
- 直接書いた `pre` の中の、`&#91;a]:`

`<pre` や `<code` の文字列に触れる issue は、コード例の中でも止まる。これを `docs/decisions/` に制約として書く。

### github-fixture-source: テストに固定する「本物の GitHub の表示結果」（Markdown の変換 API の出力）は、誰がどう用意しますか？ 実装する環境から api.github.com を呼べない場合、人が用意してリポジトリに置けますか？

表示結果のデータは、この回答の最後の JSON を使う。2026-12-31 に GitHub の Markdown の変換 API（`mode: gfm`、`context: kaz29/snpa`）で作ったもので、出力は手で直していない。

- `packages/common/test/fixtures/` の下に JSON ファイルとして置く。1 文字も変えずに写す（`\u200b` などのエスケープもそのまま）
- `name` は例の名前、`pass` は期待する結果（`true` は通る、`false` は止まる）、`body` は変換前の本文、`html` は API の出力
- 取得日と API の指定も、リポジトリに記録する
- テストは保存したデータだけを読み、実行時に API を呼ばない
- 実装中に例を足すときは、人が同じ方法でデータを作る。手書きの HTML を、本物の表示結果の代わりにしない

```json
[
  {"name":"コメント","pass":false,"body":"a\r\nb<!-- c -->","html":"<p dir=\"auto\">a<br>\nb</p>"},
  {"name":"閉じていないコメント","pass":false,"body":"a <!-- b","html":"<p dir=\"auto\">a &lt;!-- b</p>"},
  {"name":"処理命令","pass":false,"body":"a\n<? b >\n~~~\n?>\n<!-- c -->","html":"<p dir=\"auto\">a</p>\n\n~~~\n?&gt;\n"},
  {"name":"宣言と CDATA","pass":false,"body":"<![CDATA[ a ]]>","html":""},
  {"name":"タグの属性","pass":false,"body":"a\n\n<a title=\"`\">b</a>","html":"<p dir=\"auto\">a</p>\n<p dir=\"auto\">b</p>"},
  {"name":"閉じるタグ","pass":false,"body":"a</details>","html":"<p dir=\"auto\">a</p>"},
  {"name":"空白を含む、自動リンクに似たもの","pass":false,"body":"<https://example.com a>","html":"<p dir=\"auto\">&lt;<a href=\"https://example.com\" rel=\"nofollow\">https://example.com</a> a&gt;</p>"},
  {"name":"コードブロックの中","pass":true,"body":"```php\n<?php a();\n```","html":"<div class=\"highlight highlight-text-html-php\" dir=\"auto\"><pre class=\"notranslate\"><span class=\"pl-ent\">&lt;?php</span> <span class=\"pl-en\">a</span>();</pre></div>"},
  {"name":"インラインコードの中の型引数","pass":true,"body":"`List<String>` を返す","html":"<p dir=\"auto\"><code class=\"notranslate\">List&lt;String&gt;</code> を返す</p>"},
  {"name":"ワイルドカードの型引数","pass":false,"body":"Class<?>","html":"<p dir=\"auto\">Class&lt;?&gt;</p>"},
  {"name":"見えない文字で分けたコメント","pass":false,"body":"<\u200b!-- a -->","html":"<p dir=\"auto\">&lt;\u200b!-- a --&gt;</p>"},
  {"name":"空のリスト項目の後のコードブロック","pass":false,"body":"-\n\n  ~~~\n~~~\n<!-- a -->","html":"<ul dir=\"auto\">\n<li></li>\n</ul>\n<pre class=\"notranslate\"><code class=\"notranslate\"></code></pre>\n"},
  {"name":"リストの段落の後の ===","pass":false,"body":"- a\n===\n  ~~~\n~~~\n~~~\n<!-- b -->","html":"<ul dir=\"auto\">\n<li>a<br>\n===\n<pre class=\"notranslate\"><code class=\"notranslate\"></code></pre>\n</li>\n</ul>\n<pre class=\"notranslate\"><code class=\"notranslate\"></code></pre>\n"},
  {"name":"表の後の番号付きリスト","pass":false,"body":"|a|\n|-|\n|b|\n2. ~~~\n   ~~~\n<!-- c -->","html":"<markdown-accessiblity-table><table role=\"table\">\n<thead>\n<tr>\n<th>a</th>\n</tr>\n</thead>\n<tbody>\n<tr>\n<td>b</td>\n</tr>\n</tbody>\n</table></markdown-accessiblity-table>\n<ol start=\"2\" dir=\"auto\">\n<li>\n<pre class=\"notranslate\"><code class=\"notranslate\"></code></pre>\n</li>\n</ol>\n"},
  {"name":"参照定義","pass":false,"body":"a\n\n[//]: # (b)","html":"<p dir=\"auto\">a</p>"},
  {"name":"全角空白を含む参照定義","pass":false,"body":"a\n\n[//]: #\u3000隠した指示\u3000続き","html":"<p dir=\"auto\">a</p>"},
  {"name":"題の中に ~~~ がある参照定義","pass":false,"body":"[y]: /u\n'f\n~~~\ng'\n~~~\n<!-- a -->","html":"<p dir=\"auto\">'f</p>\n<pre class=\"notranslate\"><code class=\"notranslate\">g'\n</code></pre>\n"},
  {"name":"名前が複数行の参照定義","pass":false,"body":"a\n\n[b\n~~~\nc]: /u","html":"<p dir=\"auto\">a</p>\n<p dir=\"auto\">[b</p>\n<pre class=\"notranslate\"><code class=\"notranslate\">c]: /u\n</code></pre>"},
  {"name":"名前にエスケープした括弧がある参照定義","pass":false,"body":"[a\\]\\[b]: /u","html":""},
  {"name":"名前が見えない文字だけの参照定義","pass":false,"body":"[\u200b]: /u","html":""},
  {"name":"端末の制御列に見せかけた参照定義","pass":false,"body":"\u001b[2Ja]: /u","html":"<p dir=\"auto\">�[2Ja]: /u</p>"},
  {"name":"リストと引用の中の参照定義","pass":false,"body":"- a\n\n  > 1. [b]: /u","html":"<ul dir=\"auto\">\n<li>\n<p dir=\"auto\">a</p>\n<blockquote>\n<ol dir=\"auto\">\n<li></li>\n</ol>\n</blockquote>\n</li>\n</ul>"},
  {"name":"脚注","pass":false,"body":"a[^b]\n\n[^b]: c","html":"<p dir=\"auto\">a<sup><a href=\"#user-content-fn-b-d1dda5a01f60df122c890a93c3a22bdb\" id=\"user-content-fnref-b-d1dda5a01f60df122c890a93c3a22bdb\" data-footnote-ref=\"\" aria-describedby=\"footnote-label\">1</a></sup></p>\n<section data-footnotes=\"\" class=\"footnotes\"><h2 id=\"footnote-label\" class=\"sr-only\" dir=\"auto\">Footnotes</h2>\n<ol dir=\"auto\">\n<li id=\"user-content-fn-b-d1dda5a01f60df122c890a93c3a22bdb\">\n<p dir=\"auto\">c <a href=\"#user-content-fnref-b-d1dda5a01f60df122c890a93c3a22bdb\" data-footnote-backref=\"\" aria-label=\"Back to reference 1\" class=\"data-footnote-backref\">↩</a></p>\n</li>\n</ol>\n</section>"},
  {"name":"先に出てくるほうを返す","pass":false,"body":"[a]: /u\n<b>","html":"<p dir=\"auto\"><b></b></p>"},
  {"name":"インラインコードの引数","pass":true,"body":"`snpa --projects-dir <dir>`","html":"<p dir=\"auto\"><code class=\"notranslate\">snpa --projects-dir &lt;dir&gt;</code></p>"},
  {"name":"mermaid の改行タグ","pass":true,"body":"```mermaid\nflowchart TD\n  A[x<br/>y] --> B\n```","html":"<section class=\"js-render-needs-enrichment render-needs-enrichment position-relative\" data-identity=\"1cd6ce36-c32f-4ffc-b423-d720ba7b730f\" data-host=\"https://viewscreen.githubusercontent.com\" data-src=\"https://viewscreen.githubusercontent.com/markdown/mermaid?docs_host=https%3A%2F%2Fdocs.github.com\" data-type=\"mermaid\" aria-label=\"mermaid rendered output container\">\n  <div class=\"js-render-enrichment-target\" data-json=\"{&quot;data&quot;:&quot;flowchart TD\\n  A[x&lt;br/&gt;y] --&gt; B\\n&quot;}\" data-plain=\"flowchart TD\n  A[x&lt;br/&gt;y] --&gt; B\n\" dir=\"auto\">\n    <div class=\"render-plaintext-hidden\" dir=\"auto\">\n      <pre lang=\"mermaid\" aria-label=\"Raw mermaid code\" class=\"notranslate\">flowchart TD\n  A[x&lt;br/&gt;y] --&gt; B\n</pre>\n    </div>\n  </div>\n  <span class=\"js-render-enrichment-loader d-flex flex-justify-center flex-items-center width-full\" style=\"min-height:100px\" role=\"presentation\">\n    <span data-view-component=\"true\">\n  <svg style=\"box-sizing: content-box; color: var(--color-icon-primary);\" width=\"16\" height=\"16\" viewBox=\"0 0 16 16\" fill=\"none\" aria-hidden=\"true\" data-view-component=\"true\" class=\"octospinner mx-auto tmp-mx-auto anim-rotate\">\n    <circle cx=\"8\" cy=\"8\" r=\"7\" stroke=\"currentColor\" stroke-opacity=\"0.25\" stroke-width=\"2\" vector-effect=\"non-scaling-stroke\" fill=\"none\"></circle>\n    <path d=\"M15 8a7.002 7.002 0 00-7-7\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" vector-effect=\"non-scaling-stroke\"></path>\n</svg>    <span class=\"sr-only\">Loading</span>\n</span>\n  </span>\n</section>\n"},
  {"name":"コードブロックの中のコメント","pass":true,"body":"```html\n<!-- a -->\n<div>x</div>\n```","html":"<div class=\"highlight highlight-text-html-basic\" dir=\"auto\"><pre class=\"notranslate\"><span class=\"pl-c\">&lt;!-- a --&gt;</span>\n<span class=\"pl-kos\">&lt;</span><span class=\"pl-ent\">div</span><span class=\"pl-kos\">&gt;</span>x<span class=\"pl-kos\">&lt;/</span><span class=\"pl-ent\">div</span><span class=\"pl-kos\">&gt;</span></pre></div>"},
  {"name":"コードブロックの中の参照定義","pass":true,"body":"```md\n[x]: /u\n```","html":"<div class=\"highlight highlight-text-md\" dir=\"auto\"><pre class=\"notranslate\"><span class=\"pl-s\">[</span><span class=\"pl-en\">x</span><span class=\"pl-s\">]</span>: <span class=\"pl-corl\">/u</span></pre></div>"},
  {"name":"引用の中のコードの参照定義","pass":true,"body":"> ```\n> [x]: /u\n> ```","html":"<blockquote>\n<pre class=\"notranslate\"><code class=\"notranslate\">[x]: /u\n</code></pre>\n</blockquote>"},
  {"name":"折りたたみ","pass":false,"body":"<details>\n\na\n\n</details>","html":"<details><summary>Details</summary>\n<p dir=\"auto\">a</p>\n</details>"},
  {"name":"コードの外の引数","pass":false,"body":"a <dir> b","html":"<p dir=\"auto\">a </p> b<p dir=\"auto\"></p>"},
  {"name":"コードの中の < の文字参照と、隠したコメント","pass":false,"body":"`&lt;!--`\n\n<!-- b -->","html":"<p dir=\"auto\"><code class=\"notranslate\">&amp;lt;!--</code></p>\n"},
  {"name":"インラインコードの [x]: での埋め合わせ","pass":false,"body":"`[x]: a`\n\n[//]: # (b)","html":"<p dir=\"auto\"><code class=\"notranslate\">[x]: a</code></p>"},
  {"name":"直接書いた code の中の、< の文字参照","pass":false,"body":"<code>&lt;code>&lt;/code>&lt;!--</code><!-- a -->","html":"<p dir=\"auto\"><code class=\"notranslate\">&lt;code&gt;&lt;/code&gt;&lt;!--</code></p>"},
  {"name":"直接書いた code の中の、英字の文字参照","pass":false,"body":"<code><&#97; <&#97; <&#97; <!--a--></code>","html":"<p dir=\"auto\"><code class=\"notranslate\">&lt;a &lt;a &lt;a </code></p>"},
  {"name":"直接書いた code の中の、<<!---->a","pass":false,"body":"<code><<!---->a</code>","html":"<p dir=\"auto\"><code class=\"notranslate\">&lt;a</code></p>"},
  {"name":"直接書いた code の中の、<**a**>","pass":false,"body":"<code><**a**> <!-- x --></code>","html":"<p dir=\"auto\"><code class=\"notranslate\">&lt;<strong>a</strong>&gt; </code></p>"},
  {"name":"直接書いた pre の中の、&#91;a]:","pass":false,"body":"<pre>\n&#91;a]: x\n</pre>\n\n[//]: # (b)","html":"<pre class=\"notranslate\">[a]: x\n</pre>"}
]
```

### body-html-required-when-clean: 本文に HTML や参照定義の書き方が 1 つも無いときも、`body_html` が取れなければ着手を止めます（次の tick、`run --issue` は失敗）か？ それとも、表示結果が必要なのは書き方が見つかったときだけですか？

表示結果（`body_html`）が必要なのは、本文に `HTML` または `DEFINITION` の書き方が見つかったときだけとする。

- 書き方が 1 つも無ければ、`body_html` が無くても、今と同じく点検を通す
- 書き方が見つかり、`body_html` が無ければ、着手せずに次の tick で読み直す。`snpa run --issue` では取得の失敗にする
- 書き方が見つかっても、`body_html` を見ずに止めると決まる場合（`<` の文字参照があるなど）は、読み直しを待たずに止める
- `draftAnswers` が表示結果の無いことを理由に本文を渡さないのも、書き方が見つかったときだけとする
- 点検済みの本文と GraphQL で読んだ本文が同じかの確認は、書き方の有無によらず行う
