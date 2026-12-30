/* 受け取った環境変数を残す偽の proposer。引数の 1 つ目はプロジェクト名 */
import { text } from "node:stream/consumers";
import { record } from "./auth-record.js";

const [project, option] = process.argv.slice(2);
record("proposer", `/projects/${project}/`);
if (option !== "--check") {
  await text(process.stdin);
  console.log(JSON.stringify([{ blockerId: "b1", answer: "最大100" }]));
}
