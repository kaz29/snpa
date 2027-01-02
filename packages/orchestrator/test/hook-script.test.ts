import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { describe, it } from "node:test";

/* 文書にある、レビューを頼むスクリプトの例を、偽の gh と jq で動かす（docs/specs/issue-193.md） */

const root = resolve(import.meta.dirname, "../../..");
const URL_ = "https://github.com/your-org/your-repo/pull/34";
const DELIVERY = "0b0e6c1e-6f0b-4c39-9d55-0a4b8f6f7a11";

function example(path: string): string {
  const blocks = [...readFileSync(join(root, path), "utf8").matchAll(/^```(?:bash|sh)\n([\s\S]*?)^```/gm)].map((m) => m[1]!);
  const scripts = blocks.filter((b) => b.startsWith("#!") && b.includes("deliveryId"));
  assert.equal(scripts.length, 1, `${path} のスクリプトの例`);
  return scripts[0]!;
}

/** スクリプトの例が使う形の jq だけを真似る（.a.b と、`// empty`） */
const FAKE_JQ = `
const filter = process.argv.slice(2).filter((a) => a !== "-r" && a !== "-er" && a !== "-e").join(" ");
const m = /^\\.([\\w.]+)( \\/\\/ empty)?$/.exec(filter);
if (!m) { console.error("fake jq: " + filter); process.exit(64); }
let v = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
for (const key of m[1].split(".")) v = v?.[key];
if (v != null) console.log(String(v));
else if (!m[2]) console.log("null");
`;

/** 渡した状態の PR を返す gh。fail に挙げた操作（isDraft、comments、comment）は失敗する */
const FAKE_GH = `
const fs = require("node:fs");
const dir = process.env.FAKE_DIR;
const args = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync(dir + "/state.json", "utf8"));
const option = (name) => args[args.indexOf(name) + 1];
const fail = (what) => {
  if (!state.fail.includes(what)) return;
  console.error("fake gh: " + what + " failed");
  process.exit(1);
};
if (args[0] === "pr" && args[1] === "view" && args.includes("--jq")) {
  const jq = option("--jq");
  if (jq === ".isDraft") { fail("isDraft"); console.log(String(state.isDraft)); }
  else if (jq === ".comments[].body") { fail("comments"); for (const body of state.comments) console.log(body); }
  else { console.error("fake gh: " + jq); process.exit(64); }
} else if (args[0] === "pr" && args[1] === "comment") {
  fail("comment");
  state.comments.push(option("--body"));
  fs.writeFileSync(dir + "/state.json", JSON.stringify(state));
} else {
  console.error("fake gh: " + args.join(" "));
  process.exit(64);
}
`;

interface State {
  isDraft?: boolean;
  comments?: string[];
  fail?: string[];
}

function setup(path: string, state: State = {}, pr: unknown = { number: 34, url: URL_ }) {
  const dir = mkdtempSync(join(tmpdir(), "hook-script-"));
  for (const [name, source] of [["jq", FAKE_JQ], ["gh", FAKE_GH]] as const) {
    writeFileSync(join(dir, name), `#!${process.execPath}\n${source}`, { mode: 0o755 });
  }
  const script = join(dir, "request-review.sh");
  writeFileSync(script, example(path), { mode: 0o755 });
  const file = join(dir, "state.json");
  writeFileSync(file, JSON.stringify({ isDraft: false, comments: [], fail: [], ...state }));
  const run = () =>
    spawnSync(script, [], {
      input: JSON.stringify({ schemaVersion: 1, event: "review", deliveryId: DELIVERY, pr }),
      env: { PATH: `${dir}${delimiter}${process.env.PATH}`, FAKE_DIR: dir, REVIEW_GITHUB_TOKEN: "review-token" },
      encoding: "utf8",
      timeout: 30_000,
    });
  const comments = () => (JSON.parse(readFileSync(file, "utf8")) as { comments: string[] }).comments;
  assert.ok(existsSync(script));
  return { run, comments };
}

for (const path of ["packages/cli/README.md", "docs/orchestrator.md"]) {
  describe(`${path} のレビューを頼むスクリプトの例`, () => {
    it("Draft でない PR には、2 回呼ばれてもコメントを 1 件だけ付けて、0 で終わる", () => {
      const s = setup(path);
      for (let i = 0; i < 2; i++) {
        const r = s.run();
        assert.equal(r.status, 0, r.stderr);
      }
      assert.equal(s.comments().length, 1);
      assert.ok(s.comments()[0]!.includes(DELIVERY));
    });

    it("Draft の PR には、コメントを付けずに 0 で終わる", () => {
      const s = setup(path, { isDraft: true });
      const r = s.run();
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(s.comments(), []);
    });

    it("pr が null なら、コメントを付けずに 0 で終わる", () => {
      const s = setup(path, {}, null);
      const r = s.run();
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(s.comments(), []);
    });

    for (const what of ["isDraft", "comments", "comment"]) {
      it(`gh の ${what} が失敗したら、0 以外で終わり、やり直せるようにする`, () => {
        const s = setup(path, { fail: [what] });
        const r = s.run();
        assert.equal(r.signal, null);
        assert.ok(r.status !== 0, `終了コード ${r.status}: ${r.stderr}`);
        assert.ok(r.stderr.includes(`fake gh: ${what} failed`), r.stderr);
        assert.deepEqual(s.comments(), []);
      });
    }
  });
}
