import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { isShim, shimNote } from "../src/index.js";

/*
 * isShim(親のコマンドライン, 自分のコマンドライン, process.argv0, process.argv.slice(2))
 * 最後の引数は「自分に渡された引数」。スクリプトのパスと引数の境目は、コマンドラインの文字列だけでは分からない
 */
type Case = readonly [parent: string, expected: boolean];
const judge = (self: string, argv0: string, args: string[], cases: readonly Case[]) => {
  for (const [parent, expected] of cases) assert.equal(isShim(parent, self, argv0, args), expected, `親: ${parent} / 自分: ${self}`);
};

describe("shim の見分け方", () => {
  it("A: 同じ引数の node が親なら shim", () => {
    judge("node /x/snpa.mjs start c.json", "node", ["start", "c.json"], [["node /x/snpa.mjs start c.json", true]]);
    judge("/v/tools/node/bin/node /x/snpa.mjs doctor", "/v/tools/node/bin/node", ["doctor"], [
      ["node /x/snpa.mjs doctor", true],
      ["/Users/a b/.volta/bin/node /x/snpa.mjs doctor", true],
    ]);
  });

  it("B: 同じ引数の snpa が親なら shim", () => {
    judge("node /h/.volta/tools/image/packages/@snpa/cli/bin/snpa start c.json", "node", ["start", "c.json"], [
      ["/h/.volta/bin/snpa start c.json", true],
      ["snpa start c.json", true],
      ["/Users/a b/.volta/bin/snpa start c.json", true],
    ]);
    judge("node /h/image/bin/snpa start --check c.json", "node", ["start", "--check", "c.json"], [["/h/.volta/bin/snpa start --check c.json", true]]);
  });

  it("シェルを挟んだ起動は shim ではない", () => {
    judge("/v/bin/node /x/snpa.mjs start c.json", "/v/bin/node", ["start", "c.json"], [
      ["-zsh", false],
      ["sh -c node /x/snpa.mjs start c.json", false],
      ["/bin/zsh -c node /x/snpa.mjs start c.json", false],
      ["/bin/sh -ec /x/node /x/snpa.mjs start c.json", false],
      ["sh -c snpa start c.json", false],
      ["/bin/sh -ec /h/.volta/bin/snpa start c.json", false],
      ["/bin/sh /usr/local/bin/snpa start c.json", false],
      ["bash start.sh", false],
      ["bash start.sh start c.json", false],
    ]);
  });

  it("引数の違う別の node や snpa は shim ではない", () => {
    judge("node /x/snpa.mjs start c.json", "node", ["start", "c.json"], [
      ["node /x/orchestrator.ts c.json", false],
      ["node /x/snpa.mjs start d.json", false],
      ["node /x/snpa.mjs start --check c.json", false],
      ["node /y/snpa.mjs start c.json", false], // スクリプトのパスが違う
      ["node start c.json", false],
      ["snpa start d.json", false],
      ["snpa start --check c.json", false],
      ["snpa c.json", false],
      ["/h/.volta/bin/snpa", false],
      ["snpa /x/snpa.mjs start c.json", false], // B の親は、スクリプトのパスを含まない
      ["snpa reply start c.json", false],
    ]);
    // オーケストレーターが起動した sandbox の CLI
    judge("node /x/snpa.mjs doctor", "node", ["doctor"], [["node /x/snpa.mjs start --check c.json", false], ["snpa start --check c.json", false]]);
  });

  it("npm exec や npx は shim ではない", () => {
    judge("node /n/_npx/abc/node_modules/.bin/snpa start c.json", "node", ["start", "c.json"], [
      ["npm exec snpa start c.json", false],
      ["npm exec @snpa/cli start c.json", false],
      ["npx @snpa/cli start c.json", false],
      ["sh -c snpa start c.json", false],
    ]);
  });

  it("自分のコマンドラインが argv0 で始まらなければ、判断しない", () => {
    judge("node /x/snpa.mjs start c.json", "/other/node", ["start", "c.json"], [["node /x/snpa.mjs start c.json", false], ["snpa start c.json", false]]);
  });
});

it("注意に出すコマンドは、パスに空白や引用符があっても、そのまま実行できる", () => {
  const entry = join(realpathSync(mkdtempSync(join(tmpdir(), "it's a "))), "snpa.mjs");
  writeFileSync(entry, "console.log(process.argv.slice(2).join())");
  const command = /起動してください: (.*) <config\.json>$/.exec(shimNote(entry))![1]!;
  assert.equal(execFileSync("/bin/sh", ["-c", `${command} c.json`], { encoding: "utf8" }), "start,c.json\n");
  assert.doesNotMatch(shimNote(process.execPath), /'/, "要らなければ囲まない");
});
