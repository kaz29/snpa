import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { it } from "node:test";
import { parse } from "yaml";
import { Config } from "../src/orchestrator/config.js";
import { withSelf } from "../src/start.js";

const root = resolve(import.meta.dirname, "..");

it("設定の例は YAML で、コメントを持ち、そのまま検証を通る", () => {
  assert.ok(!existsSync(resolve(root, "config.example.json")), "JSON の例は残さない");
  const content = readFileSync(resolve(root, "config.example.yaml"), "utf8");
  assert.match(content, /^\s*#|\s#\s/m);
  const config = Config.parse(withSelf(parse(content), ["node", "snpa.mjs"]));
  assert.equal(config.defaultStack, "node-pnpm");
});
