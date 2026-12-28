import assert from "node:assert/strict";
import { existsSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

/* AGENTS.md は AI が毎回読む。古い内容のまま残ると、間違ったコマンドや場所を教え続けることになる */
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const read = () => readFileSync(join(ROOT, "AGENTS.md"), "utf8");
const matches = (re: RegExp) => [...new Set([...read().matchAll(re)].map((m) => m[1]!))];

describe("AGENTS.md", () => {
  it("CLAUDE.md は AGENTS.md への symlink", () => {
    assert.equal(readlinkSync(join(ROOT, "CLAUDE.md")), "AGENTS.md");
  });

  it("200 行以内", () => {
    assert.ok(read().trimEnd().split("\n").length <= 200);
  });

  it("書いてある pnpm のコマンドが、ルートの package.json にある", () => {
    const { scripts } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    const used = matches(/\bpnpm (?!install\b)([a-z][\w:-]*)/g);
    assert.ok(used.length > 0);
    assert.deepEqual(used.filter((name) => !(name in scripts)), []);
  });

  it("書いてあるパスとリンク先がある", () => {
    const paths = [
      ...matches(/`((?:packages|docs|stacks|\.github)\/[^`\s]*)`/g).filter((p) => !/[*<]/.test(p)),
      ...matches(/\]\((?!https?:)([^)#]+)[^)]*\)/g),
    ];
    assert.ok(paths.length > 0);
    assert.deepEqual(paths.filter((p) => !existsSync(join(ROOT, p))), []);
  });
});
