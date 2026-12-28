import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { it } from "node:test";

/** Docker が無い環境で、Docker の要るテストを省くか */
const skipped = (env: Record<string, string>) => {
  const code = `import { noDocker } from ${JSON.stringify(join(import.meta.dirname, "container-helpers.ts"))}; console.log("省く:", Boolean(noDocker))`;
  const { CI: _ci, SNPA_TEST_NO_DOCKER: _no, ...base } = process.env;
  const r = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code], { cwd: import.meta.dirname, encoding: "utf8", env: { ...base, PATH: "/nonexistent", ...env } });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.includes("省く: true");
};

it("Docker が無ければ、Docker の要るテストを省く。CI では省かずに失敗させ、SNPA_TEST_NO_DOCKER=1 と明示したときだけ省く", () => {
  assert.equal(skipped({}), true);
  assert.equal(skipped({ CI: "true" }), false);
  assert.equal(skipped({ CI: "true", SNPA_TEST_NO_DOCKER: "1" }), true);
  assert.equal(skipped({ CI: "true", SNPA_TEST_NO_DOCKER: "" }), false);
});
