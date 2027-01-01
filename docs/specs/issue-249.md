## 概要
run の記録を集計する `snpa report` と、そこから改善の案を作るスキル `/improve` は、使っていない。

## 影響
run の結果、時間、止まった理由を、まとめて数える方法が無くなる。記録そのものは `runs/` に残る。

## やること
- `report.ts`、`.claude/skills/improve/`、そのテスト、補完、文書、`AGENTS.md` の記述を消す
- `snpa report` は、知らないコマンドと同じ扱いにする

## 完了の条件
- 配布物に残らない
- `/snpa-watch` と `snpa skill install` は変わらない
