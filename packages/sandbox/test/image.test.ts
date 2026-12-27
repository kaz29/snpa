import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { dockerOk } from "../src/docker.js";
import { ensureImage, prepareClaudeImage } from "../src/image.js";

/* 本物の Docker は使わない。取得と作成が終わらない、偽の docker を PATH の先頭に置く */

const dir = mkdtempSync(join(tmpdir(), "fake-docker-"));
const calls = join(dir, "calls");
/** 手元にあることにするイメージ（1 行に 1 つ） */
const present = join(dir, "present");
const originalPath = process.env.PATH;
const failsWith = (code: string, message: RegExp) => (e: unknown) => (e as { code?: string }).code === code && message.test((e as Error).message);
const noop = { signal: new AbortController().signal, onLine: () => {} };
const called = () => (existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : []);

before(() => {
  writeFileSync(join(dir, "docker"), `#!/bin/sh
echo "$1" >> "${calls}"
case "$1" in
  image) grep -qx "$5" "${present}" 2>/dev/null && echo "sha256:1" || exit 1 ;;
  pull|build) echo "started $1"; exec sleep 60 ;;
  slow) exec sleep 60 ;;
  *) exit 2 ;;
esac
`);
  chmodSync(join(dir, "docker"), 0o755);
  process.env.PATH = `${dir}${delimiter}${originalPath}`;
});
after(() => {
  process.env.PATH = originalPath;
});

describe("docker の時間の上限", () => {
  it("dockerOk: 上限を過ぎたら、終了コードではなく時間切れとして、再試行できる失敗にする", async () => {
    const at = Date.now();
    await assert.rejects(dockerOk("遅い操作", ["slow"], { timeoutMs: 300 }), failsWith("DOCKER_FAILED", /遅い操作が 0\.3 秒以内に終わりませんでした/));
    assert.ok(Date.now() - at < 10_000);
  });

  it("イメージの取得が終わらなければ、上限で打ち切る", async () => {
    const at = Date.now();
    await assert.rejects(ensureImage("example.com/none:1", { ...noop, timeoutMs: 300 }), failsWith("DOCKER_FAILED", /イメージの取得（example\.com\/none:1）が 0\.3 秒以内に終わりませんでした[^]*started pull/));
    assert.ok(Date.now() - at < 10_000);
  });

  it("派生イメージの作成が終わらなければ、上限で打ち切る", async () => {
    writeFileSync(present, "base:1\n");
    writeFileSync(calls, "");
    const at = Date.now();
    await assert.rejects(
      prepareClaudeImage({ ...noop, base: "base:1", stack: "s", uid: 1000, gid: 1000, timeoutMs: 300 }),
      failsWith("DOCKER_FAILED", /派生イメージの作成.*が 0\.3 秒以内に終わりませんでした/),
    );
    assert.ok(Date.now() - at < 10_000);
    assert.deepEqual(called(), ["image", "image", "build"], "元のイメージは手元にあるので取得しない");
  });
});
