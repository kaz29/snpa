const assert = require("node:assert/strict");
const { test } = require("node:test");
const isNumber = require("is-number");

test("依存パッケージを使える", () => assert.equal(isNumber("1"), true));
