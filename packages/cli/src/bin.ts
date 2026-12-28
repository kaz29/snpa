#!/usr/bin/env node
// 配布物の入口。scripts/build.ts が dist/snpa.mjs にまとめる。リポジトリの中では、代わりに bin/snpa.mjs を使う。
import { fileURLToPath } from "node:url";
import { main } from "./main.js";

process.exit(await main(process.argv.slice(2), fileURLToPath(import.meta.url)));
