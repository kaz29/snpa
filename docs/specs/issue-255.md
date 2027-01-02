blocked by #249

## 概要
同じ言葉と関数が、orchestrator と sandbox に別々にある。多言語対応（#166）で同じ語を 2 回訳すことになり、訳もずれうる。`report` を消した後に残る重複をまとめる。

## やること
- 残っている重複を `packages/common` に置く: パスを正規の形にする `canonical`（`projects.ts` と `status-list.ts`）、シェルの引用（`check.ts` と `terminal.ts`）
- `report` と重なっていた停止の種類、フェーズの名前、時間の表示は、重複が残っていなければ動かさない

## 完了の条件
- 表示が変わらない
