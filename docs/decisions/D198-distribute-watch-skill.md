# D198: 見張りは `snpa watch` にし、`/snpa-watch` のスキルは `snpa skill install` で配る

## 決定
- 見張りの本体は `snpa watch <runsRoot>` として `packages/orchestrator` に置き、`watch.mjs` は消す
- `snpa skill install` で、`SKILL.md` を `.claude/skills/snpa-watch/`（`--user` は `~/.claude` の下）に書き出す。違う内容があれば、`--force` が無い限り上書きしない
- 原本は `.claude/skills/snpa-watch/SKILL.md` の 1 つだけにする。配布物を作るときに、`node packages/cli/bin/snpa.mjs` を `snpa` に置き換える

## 理由
[D48](../decisions.md) の不利な点のうち「このリポジトリの clone が無いと使えない」を解消する。スキルは `tsx` で `packages/*/src` を読み、clone の中の `snpa` を呼んでいたので、npm の `@snpa/cli` だけでは見張れなかった。

Claude Code のプラグインとして配る案は選ばなかった。CLI と別に入れて更新するので、CLI と手順の版がずれうる。CLI に入れれば、書き出す手順は、その版の CLI に合ったものになる。

不利な点は、書き出したファイルは自動で更新されないので、CLI の版を上げたら `--force` で書き出し直すこと。
