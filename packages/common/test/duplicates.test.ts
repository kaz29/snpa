import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

/* 同じ小さな関数は packages/common の 1 か所に置く（issue #255） */
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));

/** 一致した場所を、1 件ずつファイル名で返す */
const found = (pattern: RegExp) =>
  execFileSync("git", ["ls-files", "-co", "--exclude-standard", "packages/*.ts"], { cwd: ROOT, encoding: "utf8" })
    .split("\n")
    .filter((path) => /^packages\/[^/]+\/src\//.test(path) && existsSync(join(ROOT, path)))
    .flatMap((path) => [...readFileSync(join(ROOT, path), "utf8").matchAll(pattern)].map(() => path));

const onlyInCommon = (paths: string[]) => {
  assert.equal(paths.length, 1, paths.join("\n"));
  assert.match(paths[0]!, /^packages\/common\/src\//);
};

describe("同じ関数を重ねて持たない", () => {
  it("パスを正規の形にする canonical は、common にだけある", () => {
    onlyInCommon(found(/\b(?:function|const)\s+canonical\b/g));
  });

  it("シェルの引用で ' を逃がす処理は、common の 1 か所にだけある", () => {
    onlyInCommon(found(/'\\\\''/g));
  });
});
