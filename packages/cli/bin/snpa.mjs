#!/usr/bin/env node
// リポジトリの中で、ビルドせずに動かす入口。どこから起動されても、tsx はこのファイルの場所から解決する。
// 別プロセスを挟まないので、SIGTERM は直接届く。
import { fileURLToPath } from "node:url";
import { register } from "tsx/esm/api";

// 既定では起動した場所の tsconfig.json が効くので、読ませない
register({ tsconfig: false });
const { main } = await import("../src/main.ts");
process.exit(await main(process.argv.slice(2), fileURLToPath(import.meta.url)));
