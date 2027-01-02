blocked by #172

## 背景
#166（多言語対応）のうち、`packages/orchestrator` の文を、日本語と英語の両方にする。言語の決定と `t(ja, en)` は #172 で作ったものを使う。

## 動作
1. 利用者に見える文に、`t()` で英語を足す
   - `start` のヘルプとエラー、`start --check`、設定の検証の文（#193 で足した `hooks` の分を含む）
   - `start` の端末向けの表示（`log-view.ts`）と、日本語で書いているログ
   - `init` の表示、ヘルプ、エラー
   - 停止の理由と、issue に書くコメント
   - `reply` の表示、ヘルプ、エラーと、回答を却下した理由
   - `watch` の表示、ヘルプ、エラー（`--all` を含む）
   - `propose` の表示、ヘルプ、エラー
   - 指示書に追記する「確定事項」の見出し
2. `log-view.ts` は、英語のログを日本語の文に置き換えて端末に出している。英語のときも、元のログをそのまま出さず、日本語と同じ内容の英語の文にする。端末でないときの JSON のログのうち、既に英語のものは変えない
3. スキル `/snpa-watch`（`.claude/skills/snpa-watch/SKILL.md`）の `watch` と `reply` のコマンドに、`SNPA_LANG=ja` を付ける。スキルは `監視開始` や `回答案はまだ無い` などの日本語の表示を前提にしていて、英語の環境では手順と合わなくなるため。配布物に入る版では `SNPA_LANG=ja snpa ...` になる。#284 でスキルを英語にするまでのつなぎ
4. 訳語は、`docs/i18n.md` の対訳表に合わせる。表に無い用語を訳したら、表に足す
5. #172 で作った、訳していない文字列を見つけるテストを、`packages/orchestrator` に適用する

## 守ること
- 日本語のときの表示は変えない
- 訳さないもの: JSON の項目名と値、イベントの種類、ラベル名、コミットの trailer、既に英語のログ、AI への指示文、AI の書いた文
- 記録済みの停止や却下の理由は、書いたときの言語のまま表示する
- `packages/sandbox` のコードは import しない。契約と終了コードは変えない

## 受け入れ条件
- [ ] `SNPA_LANG=en` の別プロセスで、`start`（端末向けの表示を含む）、`start --check`、`init`、`reply`、`watch`、`propose` と、そのヘルプとエラーのうち、snpa 自身の文に日本語が出ない
- [ ] 英語のとき、issue のコメント、停止の理由、「確定事項」の見出しが英語になる
- [ ] 日本語で記録した停止を英語の環境で表示し、回答して再開できる。逆も同じ
- [ ] 英語の環境でも、`SKILL.md` に書いたコマンドの表示は日本語になる。リポジトリの原本と、配布物に入る版の両方で確かめる
- [ ] 日本語の表示を確かめる既存のテストが、書き換えずに通る

## 対象外
- `packages/sandbox`、`packages/cli`、`packages/common` の文（#173）、README（#176）
- `/snpa-watch` のスキルの英訳（#284）

> #173 と両方が入るまでは、npm に公開しない。表示に 2 つの言語が混ざるため。


## 確定事項（Issue #174 / 承認: kaz）

### japanese-from-other-packages: orchestrator の表示や issue のコメントには、`packages/common` と `packages/sandbox` が作る日本語の文も混ざります。これらは対象外（#173）ですが、#174 ではどう扱いますか？ (a) 日本語のまま #173 に任せ、#174 の受け入れ条件は orchestrator の中の文だけで判定する。(b) common の文のうち orchestrator で表示するものは、#174 で訳す（sandbox の文は #173 のまま）。

#174 で訳すのは、`packages/orchestrator` の中に書かれた文だけとする。`packages/common` と `packages/sandbox` が作る文は、orchestrator の表示、停止の理由、issue のコメントに出るものも含めて #173 で訳し、#174 では変更しない。

- #174 の受け入れ条件「snpa 自身の文に日本語が出ない」「issue のコメント、停止の理由、「確定事項」の見出しが英語になる」は、orchestrator の中に書かれた文で判定する。common と sandbox から受け取って埋め込む文（`unseenReason`、`CHECK_SNPA_VERSIONS`、停止や回答の記録を読めないときの理由、`shimNote`、doctor の出力、`status.error.message` など）は判定から外す。
- 受け取った文は、orchestrator で訳したり置き換えたりせず、そのまま表示・記録する。その前後にある orchestrator の文は英語にする。
- テストで判定から外す文は、common または sandbox から来るものだと分かるように、対象を絞って書く。
- common と sandbox から来る文も含めて英語の表示に日本語が出ないことは、#173 と #174 の両方が入った後、npm に公開する前に確かめる。
