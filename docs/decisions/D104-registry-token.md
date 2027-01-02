# D104: 認証が要る npm レジストリは、読み取り専用のトークンを作業用コンテナに渡す

## 決定
- `stack.yaml` の `registries`（`scope`、`host`、`tokenEnv`）に書いたトークンは、作業用コンテナに渡す。D25 の例外で、レジストリの読み取り専用トークンに限る。ほかの認証情報には広げない（Composer の認証情報は、後から [D105](D105-composer-auth.md) で別の例外にした）
- `registries` の `host` は、`allowHosts` に書かなくても通信を許可する（D32 の例外）
- 渡し方は、tmpfs に標準入力で書いた preload を node に読ませ、`npm_config_…` と `pnpm_config__auth` の環境変数を足す
- トークンの値がコミットや書きかけにあれば、コミットも退避もせずに捨てる

仕組みと残るリスクは [registries.md](../registries.md)。

## 理由
- Claude も実装中に依存を足すので、`setup` の間だけ渡す方法では足りない
- 環境変数の `npm_config_…` は、リポジトリの `.npmrc` を書き換えずに優先できる。npm 10.9 と pnpm 10.28.0 で確かめた
- pnpm 11 からは、スコープの対応を `npm_config_…` から読まない。`pnpm_config_@my-org:registry` も効かず、引数の `--@my-org:registry` は pnpm 12 が断る。`pnpm_config__auth` は 11.29.1 と 12.31.0 の両方で、`.npmrc` より優先された
- AI がトークンをファイルに書くと、そのまま push されうる

## 選ばなかった案
- **コマンドを起動するシェルで、環境変数を読み込む**: 直接起動した pnpm 12 にも効くが、トークンが test や lint を含むすべてのプロセスの環境変数に入る。corepack で動かせば足りる
- **中継コンテナで、送るときだけ認証情報を付ける**: D25 を守れるが、tarball の URL の扱いを含めて作りが大きい
- **`docker run -e` や `docker exec -e` で渡す**: `docker inspect` や、ホストのプロセス一覧に出る
- **ユーザーの `.npmrc` に書く**: リポジトリの `.npmrc` に負ける
- **リポジトリの `.npmrc` を書き換える、重ねてマウントする**: コミットに混ざりうる
