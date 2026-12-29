## 背景
`/snpa-watch` は、このリポジトリの clone が無いと使えない（D48 の不利な点）。`watch.mjs` は `tsx` で `packages/*/src` を直接読み、`SKILL.md` は `node packages/cli/bin/snpa.mjs` を呼ぶので、npm の `@snpa/cli` を入れただけでは見張れない。

## 動作

### `snpa watch <runsRoot> [--since <ISO 時刻>]`
- 今の `watch.mjs` と同じ出力と終了の仕方にする。読むだけで何も書かず、AI の書いた文は出さない
- 本体は `packages/orchestrator` に置き、`reply` や `report` と同じ形で `packages/cli/src/main.ts` から呼ぶ。`watch.mjs` は消し、テスト（`packages/orchestrator/test/snpa-watch.test.ts`）は移した先を動かす
- `--help`、全体の使い方、シェルの補完に足す

### `snpa skill install [--user] [--force]`
- `snpa-watch` の `SKILL.md` を、今のディレクトリの `.claude/skills/snpa-watch/` に書き出す。`--user` は `~/.claude/skills/snpa-watch/`
- 同じ内容があれば何もしない。違う内容があれば書かずに止め、`--force` で上書きできることを伝える
- 書いた場所を表示する
- 全体の使い方とシェルの補完に足す

### スキルの中身
- 原本は `.claude/skills/snpa-watch/SKILL.md` の 1 つだけにする
- 配布物を作るとき（`packages/cli/scripts/build.ts`）に dist に入れ、`node packages/cli/bin/snpa.mjs` は `snpa` にする
- 「このリポジトリの直下で動かす」のような、clone を前提にした文は、どちらでも通じる形に直す
- このリポジトリの中では、今までどおり `snpa` を入れずに使える

## 文書
- `packages/cli/README.md` に、書き出し方、使い方、版を上げたら `--force` で書き出し直すことを書く
- `docs/human-loop.md`「Claude に取り次がせる」と `AGENTS.md` の記述を合わせる
- `docs/decisions/` に、決定と理由を足す（D48 の「clone が無いと使えない」を解消する。プラグインで配らないのは、CLI と手順の版がずれうるため）
- `packages/cli/package.json` の `version` が公開済みなら上げる

## 完了の条件
- [ ] `snpa watch` が、今の `watch.mjs` のテストと同じ動作をする
- [ ] `snpa skill install` の、新規、同じ内容、違う内容、`--force`、`--user` のテストがある
- [ ] 配布物を入れた状態（`pnpm test:package`）で `snpa watch` と `snpa skill install` が動き、書き出した `SKILL.md` に `packages/` が残らない
- [ ] `pnpm typecheck` と、関係するテスト（`snpa-watch-skill.test.ts` を含む）が通る

## 対象外
- `/improve` スキルの配布
- Claude Code のプラグインとしての配布
- 見張りの通知の内容と、回答を渡す手順の変更
