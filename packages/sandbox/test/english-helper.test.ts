import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { assertEnglish, JAPANESE, node, TSX } from "../../common/test/english-check.js";

interface Seen {
  replies: Record<string, string>;
  proxyLines: string[];
  egressLines: string[];
  denied: string[];
}

/** 中継と出口を、指定した言語の CLI から起動する */
async function run(lang: "ja" | "en"): Promise<Seen> {
  const dir = mkdtempSync(join(tmpdir(), "snpa-en-helper-"));
  writeFileSync(join(dir, "docker"), `#!/bin/sh\nexec '${process.execPath}' '${join(import.meta.dirname, "fake-helper-docker.mjs")}' "$@"\n`, { mode: 0o755 });
  const r = await node(["--import", TSX, join(import.meta.dirname, "english-helper-run.ts")], {
    env: { SNPA_LANG: lang, PATH: `${dir}:${process.env.PATH}`, FAKE_DOCKER_DIR: dir, CLAUDE_CODE_OAUTH_TOKEN: "dummy-claude-token" },
  });
  assert.equal(r.code, 0, r.out + r.err);
  return JSON.parse(r.out) as Seen;
}

describe("中継と出口のコンテナの言語（docker は偽物）", () => {
  it("英語のとき、中継が返すエラーとログ、出口のログが英語になる", async () => {
    const seen = await run("en");
    for (const [name, reply] of Object.entries(seen.replies)) {
      const { error } = JSON.parse(reply) as { error: { type: string; message: string } };
      assert.equal(error.type, "invalid_request_error", name);
      assert.match(error.message, /snpa/, name);
      assertEnglish(error.message, name);
    }
    assert.match(seen.replies.toolType!, /web_fetch/);
    assert.ok(seen.proxyLines.some((l) => l.includes("GET /v1/models")), seen.proxyLines.join("\n"));
    assert.ok(seen.proxyLines.some((l) => l.includes("ECONNREFUSED")), seen.proxyLines.join("\n"));
    assertEnglish(seen.proxyLines.join("\n"));
    assert.ok(seen.egressLines.some((l) => l.includes("localhost:443") && l.includes("NOT_PUBLIC")), seen.egressLines.join("\n"));
    assertEnglish(seen.egressLines.join("\n"));
    assert.deepEqual(seen.denied, ["other.test:443"]);
  });

  it("日本語のときは、日本語のまま", async () => {
    const seen = await run("ja");
    assert.match(seen.replies.notJson!, /snpa の中継が要求を断りました: 本文が JSON ではありません/);
    assert.ok(seen.proxyLines.some((l) => l.startsWith("中継しない要求を断りました: GET /v1/models")), seen.proxyLines.join("\n"));
    assert.ok(seen.egressLines.some((l) => JAPANESE.test(l) && l.includes("localhost:443")), seen.egressLines.join("\n"));
  });
});
