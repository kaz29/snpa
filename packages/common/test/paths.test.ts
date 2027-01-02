import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { after, describe, it } from "node:test";
import { canonical } from "../src/index.js";

describe("canonical", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "canonical-")));
  after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "real", "sub"), { recursive: true });
  writeFileSync(join(root, "real", "file"), "");
  symlinkSync(join(root, "real"), join(root, "link"));
  symlinkSync(join(root, "nowhere"), join(root, "broken"));

  it("シンボリックリンクを解決して、実体のパスにする", () => {
    assert.equal(canonical(join(root, "link")), join(root, "real"));
    assert.equal(canonical(join(root, "link", "sub")), join(root, "real", "sub"));
    assert.equal(canonical(join(root, "link", "file")), join(root, "real", "file"));
  });

  it("まだ無い部分は、実在する祖先を解決した後ろに、そのまま足す", () => {
    assert.equal(canonical(join(root, "link", "new", "deeper")), join(root, "real", "new", "deeper"));
    assert.equal(canonical(join(root, "broken", "x")), join(root, "broken", "x"));
  });

  it("相対パスや、余分な区切りのあるパスも、同じ形にする", () => {
    assert.equal(canonical(relative(process.cwd(), join(root, "link", "new"))), join(root, "real", "new"));
    assert.equal(canonical(`${root}//link/./sub/`), join(root, "real", "sub"));
  });
});
