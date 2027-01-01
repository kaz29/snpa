import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { describe, it } from "node:test";

/* 端末からのシグナルは、フォアグラウンドのグループ全体に届く。後始末の docker が巻き込まれないことを、偽の docker で確かめる */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const MODULE = new URL("../src/container.ts", import.meta.url).href;

/** 呼ばれた引数を記録し、少し待ってから、ps には ID を返す */
const DOCKER = `#!/bin/sh
echo "start $1" >> "$DOCKER_LOG"
sleep 0.5
echo "end $1" >> "$DOCKER_LOG"
if [ "$1" = ps ]; then echo c1; fi
`;

describe("後始末の docker と端末のシグナル", { concurrency: true }, () => {
  for (const sig of ["SIGHUP", "SIGINT"] as const) {
    it(`後始末の間に ${sig} がグループ全体に届いても、コンテナを消し終える`, { timeout: 30_000 }, async () => {
      const dir = mkdtempSync(join(tmpdir(), "docker-"));
      const log = join(dir, "log");
      writeFileSync(join(dir, "docker"), DOCKER);
      chmodSync(join(dir, "docker"), 0o755);
      // CLI と同じく、2 回目以降のシグナルは無視する
      const code = `
        import { removeRunContainers } from ${JSON.stringify(MODULE)};
        process.on(${JSON.stringify(sig)}, () => {});
        await removeRunContainers("k");
      `;
      const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code], {
        cwd: import.meta.dirname, detached: true, stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}`, DOCKER_LOG: log },
      });
      let output = "";
      for (const stream of [child.stdout, child.stderr]) stream.on("data", (d) => (output += d));
      const closed = new Promise<number | null>((done) => child.on("close", done));
      const lines = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
      for (const at of ["start ps", "start rm"]) {
        for (let i = 0; i < 500 && !lines().includes(at) && child.exitCode === null; i++) await sleep(20);
        if (child.exitCode === null) process.kill(-child.pid!, sig);
      }
      assert.equal(await closed, 0, output);
      assert.deepEqual(lines(), ["ps", "rm", "network", "network"].flatMap((c) => [`start ${c}`, `end ${c}`]).slice(0, lines().length));
      assert.ok(lines().includes("end rm"), output);
    });
  }
});
