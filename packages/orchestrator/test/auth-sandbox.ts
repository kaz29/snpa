/* 受け取った環境変数を残してから、偽の sandbox として動く。doctor は SNPA_TEST_DOCTOR_NG があれば失敗する */
import { record } from "./auth-record.js";

const [command] = process.argv.slice(2);
record(command!, `${process.cwd()} ${process.argv.slice(2).join(" ")}`);
if (command === "doctor") {
  const ng = Boolean(process.env.SNPA_TEST_DOCTOR_NG);
  process.stdout.write(ng ? "NG   Claude の認証: 使えません\n" : "OK   Docker: 使えます\n", () => process.exit(ng ? 30 : 0));
} else {
  await import("../scripts/fake-sandbox.js");
}
