// テスト用（--import で読み込む）: SIGHUP が届くたびに、stdout と stderr の error のリスナーの数を LISTENER_LOG に書き足す
import { appendFileSync } from "node:fs";

process.on("SIGHUP", () =>
  // ほかの受け取り手がすべて動いた後に数える
  setImmediate(() => appendFileSync(process.env.LISTENER_LOG, `${[process.stdout, process.stderr].map((s) => s.listenerCount("error")).join(",")}\n`)),
);
