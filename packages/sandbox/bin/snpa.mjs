#!/usr/bin/env node
// 作業ディレクトリ（対象リポジトリ）から起動されるので、tsx はこのファイルの場所から解決する。
// 別プロセスを挟まないので、SIGTERM は直接届く。
import { register } from "tsx/esm/api";

// 既定では起動した場所の tsconfig.json が効くので、読ませない
register({ tsconfig: false });
const { main } = await import("../src/cli.ts");
process.exit(await main(process.argv.slice(2)));
