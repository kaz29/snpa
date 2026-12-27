import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { cleanUp, noDocker, prepare, REDIS, sh } from "../container-helpers.js";

/* よく使う DB の本物のイメージを、決めた権限で起動し、作り直す（pnpm test:stacks）。書き方は docs/services.md の例と同じ。 */

const services = {
  mysql: {
    image: "mysql:8.4",
    env: { MYSQL_DATABASE: "app", MYSQL_USER: "test", MYSQL_PASSWORD: "test", MYSQL_ROOT_PASSWORD: "test" },
    ready: "mysqladmin ping -h 127.0.0.1 -utest -ptest --silent",
  },
  postgres: { image: "postgres:16-alpine", env: { POSTGRES_USER: "test", POSTGRES_PASSWORD: "test" }, ready: "pg_isready -h 127.0.0.1 -U test" },
  redis: REDIS,
};
/** サービスのコンテナの中で、データを書くコマンド。前のデータが残っていれば失敗する */
const CREATE: Record<string, string> = {
  mysql: "mysql -h 127.0.0.1 -utest -ptest app -e 'CREATE TABLE t (id INT)'",
  postgres: "PGPASSWORD=test psql -h 127.0.0.1 -U test -c 'CREATE TABLE t (id INT)'",
  redis: "redis-cli SET t 1 NX | grep -q OK",
};
const PORTS = { mysql: 3306, postgres: 5432, redis: 6379 };

describe("付随サービスの本物のイメージ", { skip: noDocker }, () => {
  after(cleanUp);
  it("ready の直後から使え、作り直すと空に戻る", { timeout: 480_000 }, async (t) => {
    const p = prepare({ services });
    const s = await p.start();
    try {
      for (const round of [1, 2]) {
        for (const [name, command] of Object.entries(CREATE)) sh("docker", ["exec", `snpa-svc-${p.key}-${name}`, "sh", "-c", command]);
        for (const [name, port] of Object.entries(PORTS)) assert.equal((await s.exec(`nc -z -w 3 ${name} ${port}`)).code, 0, `${round} 回目: ${name}`);
        await s.assertServicesRunning();
        if (round === 1) await s.resetServices();
      }
      for (const l of p.logs) t.diagnostic(l);
    } finally {
      await s.remove();
    }
  });
});
