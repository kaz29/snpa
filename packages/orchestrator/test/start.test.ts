import assert from "node:assert/strict";
import { it } from "node:test";
import { withSelf } from "../src/start.js";

it("設定の先頭の snpa を、動いている snpa 自身に置き換える", () => {
  const self = ["/n/node", "/x/snpa.mjs"];
  const cli = (sandbox: unknown) => (withSelf({ sandbox }, self) as { sandbox: { cli: unknown } }).sandbox.cli;
  assert.deepEqual((withSelf({}, self) as { sandbox: unknown }).sandbox, { cli: self }, "sandbox ごと省略");
  assert.deepEqual(cli({ stallTimeoutMs: 1 }), self, "cli だけ省略");
  assert.deepEqual(cli({ cli: ["snpa", "--stacks-dir", "/s"] }), [...self, "--stacks-dir", "/s"]);
  assert.deepEqual(cli({ cli: ["/n/node", "snpa"] }), ["/n/node", "snpa"], "先頭だけを見る");
  assert.deepEqual(withSelf({ proposer: { command: ["snpa", "propose", "claude"], timeoutMs: 1 } }, self), {
    sandbox: { cli: self }, proposer: { command: [...self, "propose", "claude"], timeoutMs: 1 },
  });
  // 形の誤りは、後の検証に任せる
  assert.equal(withSelf(null, self), null);
  assert.equal(cli({ cli: "snpa" }), "snpa");
  assert.deepEqual(withSelf({ sandbox: 1, proposer: [] }, self), { sandbox: 1, proposer: [] });
});
