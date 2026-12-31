# github-body-html.json

issue の本文と、GitHub が作った表示結果の組（`docs/specs/issue-256.md` の確定事項 `github-fixture-source`）。

- 取得日: 2026-12-31
- API: GitHub の Markdown の変換 API（`POST /markdown`、`mode: gfm`、`context: kaz29/snpa`）
- 出力は手で直していない。テストはこのファイルだけを読み、API を呼ばない
- `name` は例の名前、`pass` は期待する結果（`true` は通る）、`body` は変換前の本文、`html` は API の出力
- 例を足すときは、人が同じ方法で作る。手書きの HTML を、本物の表示結果の代わりにしない
