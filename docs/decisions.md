# 決定済みの方針

変更するときはここを更新し、理由も書き換えること。

| # | 決定 | 理由 |
|---|---|---|
| D1 | Node.js + TypeScript の pnpm monorepo（`common` / `orchestrator` / `sandbox`）。Python は使わない | 契約の型と実行時検証（zod）を両側で共有するため |
| D2 | takt は使わず自前で作る。設計は OpenAI Symphony を参考（ポーリング型、issue ごとの隔離 workspace、人レビュー待ちへの引き渡し） | 必要な制御（ブロッカー承認・ループ上限）を最小構成で持つため |
| D3 | オーケストレーターと sandbox は CLI 境界のみで疎結合。契約は `request.json` / `status.json` / `events.jsonl` / 終了コード（0, 10, 20, 30, 40, 130） | 単体実行・偽 CLI での e2e・別言語実装を可能にする |
| D4 | 状態は DB を持たず、トラッカーのラベル + `runs/<runId>/` のファイルに置く。内部状態は `state.json`、人とのやり取りは `stops/`・`receipts/`（agent → factory）と `replies/`（factory → agent）に分け、それぞれ書き手を 1 つにする | 運用を単純に保ち、書き込みの競合を避けるため。issue は依頼・状態ラベル・結果だけにし、途中のやり取りで読みにくくしない。詳細は [human-loop.md](human-loop.md) |
| D5 | トラッカーは GitHub Issues。着手は `ai:ready` ラベル | |
| D6 | 作業ブランチ `ai/issue-N` はオーケストレーターが作る。sandbox はその HEAD から積む | ブランチの所有者を一本化し、再開・人の介入を扱いやすくする |
| D7 | 仕様ドキュメントの修正は同じブランチのコミット（`docs(spec): ...` + `Approved-by:` トレーラー）。別 PR にしない | 仕様と実装の対応をレビューで一度に見られるようにする |
| D8 | ブロッカーは AI が回答案を `stops/` に書く → 人が `replies/` に回答 → 仕様に追記・コミット・push → `resume`。往復上限あり（既定 3）。回答するのは `runs/` のあるマシンに入れる人だけとし、issue コメントと `ai:approved` による承認は廃止する | AI に仕様を勝手に決めさせず、判断の記録を仕様コミットに残す。経路を一本化し、どの回答が正かの判定を不要にする。詳細は [human-loop.md](human-loop.md) |
| D9 | ループ上限超過（20）は人判断。`ai:ready` 付け直しと、`blocked` 以外の停止への `resume` 回答でループ回数リセット。`blocked` 解消後の再開と自動再試行は回数を引き継ぎ、中断したループをやり直す。オーケストレーターが `request.loopStart` で渡す | 人が判断した後の再開には新しい上限を与える。引き継ぐと再開直後にまた上限で止まるため。再開理由ではなく番号で渡すのは、sandbox が前回の状態から推測すると、仕切り直しの直後に落ちたとき古い番号を引き継ぐため |
| D10 | sandbox は Claude CLI（headless）をコンテナ内で動かす。ホストの clone をマウントし、依存ディレクトリは named volume を重ねる | 隔離と I/O 性能の両立 |
| D11 | push と PR 作成はコンテナ外（ホスト側の CLI プロセス）。GitHub 認証情報をコンテナに渡さない | コンテナ内の AI に書き込み権限を与えない |
| D12 | `status.json` と終了コードが食い違ったら `status.json` を正とする | 終了コードは表現力が乏しく、プロセス監視の一次判定に留める |
| D13 | ログファイルは単一ライター（sandbox: `events.jsonl`、オーケストレーター: `orchestrator-events.jsonl`） | 追記の競合を避ける |
| D14 | パッケージはビルドせず TS ソースを直接参照し tsx で実行 | 配布の必要が出るまで単純に保つ |
| D15 | sandbox CLI は `packages/sandbox` に新規に作る。社内の既存 CLI は取り込まず、参照もしない (#11) | 会社の資産なので、このリポジトリでは使えないため |
