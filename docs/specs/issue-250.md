## 概要
回答案を Copilot CLI で作る `snpa propose copilot` は、使っていない。`snpa propose claude` は残す。

## 影響
`proposer.command` に書いている人は、起動や回答案の作成が失敗する。Claude 版か、自作のコマンドに替える必要がある。

## やること
- Copilot 版の proposer と、そのテスト、文書を消す
- `snpa propose copilot` は、消したことと替え方を示して失敗する。`snpa start --check` でも分かるようにする
- `docs/copilot-cli.md`（sandbox の中で Copilot を使う設計案、#77）は残し、proposer を前提にした記述だけを直す

## 完了の条件
- `snpa propose claude` の動きが変わらない
- 決定と理由を `docs/decisions/` に書く
