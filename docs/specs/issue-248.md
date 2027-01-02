## 概要
v0.1.0 より前の `state.json`（コメントでの承認。`awaiting_approval` と `pendingEscalation`）が残っていれば、起動を止める処理がある。npm から入れた人の `runs/` には、この形式は無い。

## やること
- `assertNoLegacyStates` と `LegacyStateError` を消す
- これを起動の失敗の材料に使っているテストは、別の失敗に置き換える
- `docs/human-loop.md` の「移行」と `docs/orchestrator.md` の記述を消す
- 設定の廃止した項目（`approvers`、`sandbox.command`、`sandbox.cleanCommand`）の案内は残す

## 完了の条件
- 起動時の、ほかの点検は変わらない
