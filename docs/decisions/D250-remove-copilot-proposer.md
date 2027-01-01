# D250: 回答案を Copilot CLI で作る `snpa propose copilot` を消す

D33 のうち、「回答案は Copilot CLI でも作れるようにする」を取り下げる。AI の CLI ごとに別のコマンドにし、`proposer.command` で選ぶ形は変えない。

- 使っていないので消す。`snpa propose claude` は残す
- `snpa propose copilot` は、黙って無くさず、消したことと替え方（Claude 版か、自作のコマンド）を示して失敗する。未知の名前の使い方の表示だけでは、替え方に気づけないため
- `proposer.command` に残っていると、`snpa start`（`--all` も）は起動時に止め、`--check` は NG にする。起動を続けると、回答案を作るときまで気づけないため（#250 で承認）
- 見分けるのは、`snpa`（動いている snpa の入口と、`npx @snpa/cli` のようなパッケージ名を含む）に `propose copilot` を渡すコマンドだけ。自作のコマンドは、引数に同じ語があっても止めない。別の名前のラッパーや、`sh -c "snpa propose copilot"` のようなシェルの文字列を経由する場合は、起動時には見分けず、`--check` と回答案の作成で失敗する
- `COPILOT_GITHUB_TOKEN` の扱いは変えない。自作のコマンドが使うことがあるため、取り除いた認証情報と同じ値でも残す（D226）
- sandbox の中で Copilot を使う設計案（[copilot-cli.md](../copilot-cli.md)、#77）は残す
