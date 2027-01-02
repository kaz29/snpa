import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const SNPA = fileURLToPath(new URL("../bin/snpa.mjs", import.meta.url));

describe("sandbox CLI の言語の指定", () => {
  it("SNPA_LANG が不正なら、直し方を示して、終了コード 30 で止まる", () => {
    const r = spawnSync(process.execPath, [SNPA, "--help"], { env: { PATH: process.env.PATH, SNPA_LANG: "fr" }, encoding: "utf8" });
    assert.equal(r.status, 30, r.stderr);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /SNPA_LANG/);
    assert.match(r.stderr, /[ぁ-ん]/);
  });
});
