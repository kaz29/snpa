import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { docker, dockerOk } from "../src/docker.js";

/* 別のグループに分かれる前に端末のシグナルで落ちた docker の扱い。時機に頼らないよう、偽の docker が自分にシグナルを送って落ちる */

const path = process.env.PATH;
afterEach(() => void (process.env.PATH = path));

/** 呼ばれるたびに引数を記録する偽の docker を PATH に置く。body では、$n が何回目の呼び出しかを表す */
function fakeDocker(body: string) {
  const dir = mkdtempSync(join(tmpdir(), "docker-retry-"));
  const log = join(dir, "log");
  writeFileSync(join(dir, "docker"), `#!/bin/sh\necho "$*" >> '${log}'\nn=$(($(wc -l < '${log}')))\n${body}\n`);
  chmodSync(join(dir, "docker"), 0o755);
  process.env.PATH = `${dir}${delimiter}${path}`;
  return () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
}

describe("起動の途中で落ちた docker", { timeout: 30_000 }, () => {
  for (const sig of ["HUP", "INT", "TERM"]) {
    it(`signal を渡さない docker が SIG${sig} で落ちたら、同じ引数と入力でやり直す`, async () => {
      const calls = fakeDocker(`[ "$n" = 1 ] && kill -s ${sig} $$\ncat`);
      const r = await docker(["rm", "-f", "c1"], { input: "入力" });
      assert.deepEqual([r.code, r.timedOut, r.stdout], [0, false, "入力"]);
      assert.deepEqual(calls(), ["rm -f c1", "rm -f c1"]);
    });
  }

  it("続けて何度か落ちても、動くまでやり直す", async () => {
    const calls = fakeDocker(`[ "$n" -le 3 ] && kill -s HUP $$\necho ok`);
    assert.equal(await dockerOk("確認", ["ps"]), "ok");
    assert.equal(calls().length, 4);
  });

  it("シグナルではなく失敗で終わったものは、やり直さない", async () => {
    const calls = fakeDocker("exit 3");
    assert.equal((await docker(["ps"])).code, 3);
    assert.equal(calls().length, 1);
  });

  it("時間切れで止めたものは、やり直さない", async () => {
    const calls = fakeDocker("exec sleep 30");
    const r = await docker(["ps"], { timeoutMs: 1_000 });
    assert.equal(r.timedOut, true);
    assert.equal(calls().length, 1);
  });

  it("signal を渡した docker は、シグナルで落ちてもやり直さない", async () => {
    const calls = fakeDocker(`[ "$n" = 1 ] && kill -s HUP $$\necho ok`);
    const r = await docker(["ps"], { signal: new AbortController().signal });
    assert.notEqual(r.code, 0);
    assert.equal(calls().length, 1);
  });
});
