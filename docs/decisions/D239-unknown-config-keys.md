# D239: 設定の知らない項目はエラーにする

## 決定
`config.yaml` / `config.json` の直下と、`repo`、`sandbox`、`proposer`、`labels`、`git` の知らない項目は、起動時と `--check` でエラーにする（`src/orchestrator/config.ts`）。項目の場所と、書ける項目の一覧を示し、書かれた値は出さない。`auth` は、項目名も出さない今の動きのままにする。

## 理由
黙って捨てると、書き間違いに気づけないまま既定値で動く。例えば `repo.baseBrnach: develop` は、`main` を起点に実装が進む。

## 影響
余分な項目のある設定は、更新すると起動しなくなる。`snpa status --all` でも、そのプロジェクトは「設定を読めません」になる。
