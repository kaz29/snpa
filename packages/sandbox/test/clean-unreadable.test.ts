import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

/* snpa clean は、読めない status.json を「無い」と扱わない（docs/specs/issue-245.md） */

const here = dirname(fileURLToPath(import.meta.url));
const BIN = resolve(here, "../bin/snpa.mjs");
const fixture = JSON.parse(readFileSync(resolve(here, "../../common/fixtures/status.succeeded.json"), "utf8"));

/** 呼ばれた引数を記録するだけの偽の docker を PATH の先頭に置いて、snpa clean を実行する */
function clean(status: string | null) {
  const root = mkdtempSync(join(tmpdir(), "clean-"));
  const out = join(root, "out");
  const bin = join(root, "bin");
  mkdirSync(out);
  mkdirSync(bin);
  const calls = join(root, "docker.log");
  writeFileSync(join(bin, "docker"), '#!/bin/sh\necho "$@" >> "$FAKE_DOCKER_LOG"\n');
  chmodSync(join(bin, "docker"), 0o755);
  const path = join(out, "status.json");
  if (status !== null) writeFileSync(path, status);
  const r = spawnSync(process.execPath, [BIN, "clean", "--output-dir", out], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}`, FAKE_DOCKER_LOG: calls },
  });
  return {
    code: r.status,
    output: r.stdout + r.stderr,
    status: () => (existsSync(path) ? readFileSync(path, "utf8") : null),
    docker: () => (existsSync(calls) ? readFileSync(calls, "utf8") : ""),
  };
}

describe("clean と status.json", () => {
  for (const [name, status, reason] of [
    ["知らない state がある", JSON.stringify({ ...fixture, state: "paused" }), /state/],
    ["知らない phase がある", JSON.stringify({ ...fixture, phase: "deploy" }), /phase/],
    ["知らない schemaVersion", JSON.stringify({ ...fixture, schemaVersion: 2 }), /schemaVersion/],
    ["JSON でない", "{", /status\.json/],
    ["空", "", /status\.json/],
  ] as const) {
    it(`読めなければ（${name}）、何も消さずに理由と片付け方を示して失敗する`, () => {
      const r = clean(status);
      assert.notEqual(r.code, 0, r.output);
      assert.notEqual(r.code, null, r.output);
      assert.match(r.output, /status\.json/);
      assert.match(r.output, reason);
      assert.match(r.output, /版[^]*混ざ|混ざ[^]*版/);
      // 人が片付けられるように: run が動いていないことを確かめ、status.json を消してから、もう一度 clean する
      assert.match(r.output, /動いていない/);
      assert.match(r.output, /消し/);
      assert.match(r.output, /もう一度[^]*clean/);
      assert.equal(r.docker(), "", "docker に何もしない");
      assert.equal(r.status(), status);
    });
  }

  for (const [name, status] of [
    ["status.json が無ければ", null],
    ["知らない項目が増えただけなら", JSON.stringify({ ...fixture, addedLater: 1 })],
  ] as const) {
    it(`${name}、今までどおり片付ける`, () => {
      const r = clean(status);
      assert.equal(r.code, 0, r.output);
      assert.match(r.docker(), /^volume ls /m);
    });
  }
});
