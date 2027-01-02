import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { describe, it } from "node:test";
import { z } from "zod";
import { diagnose, formatChecks } from "../src/check.js";
import { Config } from "../src/orchestrator/config.js";
import { fakeHook } from "./hook-helpers.js";

/* 完了の hook の設定、起動前の点検、文書（docs/specs/issue-193.md） */

const base = (over: Record<string, unknown> = {}) => ({
  repo: { owner: "o", name: "r", cloneUrl: "/r.git" },
  runsRoot: "/runs",
  sandbox: { cli: ["snpa"] },
  ...over,
});
const parsed = (hooks: unknown) => (Config.parse(base({ hooks })) as unknown as { hooks?: { review?: { command: string[]; timeoutMs: number } } }).hooks;
function errorOf(hooks: unknown): string {
  const r = Config.safeParse(base({ hooks }));
  assert.ok(!r.success, `エラーになる: ${JSON.stringify(hooks)}`);
  return z.prettifyError(r.error);
}

describe("hooks の設定", () => {
  it("timeoutMs は省略でき、既定は 60000", () => {
    assert.deepEqual(parsed({ review: { command: ["x", "y"] } })?.review, { command: ["x", "y"], timeoutMs: 60_000 });
    assert.equal(parsed({ review: { command: ["x"], timeoutMs: 5 } })?.review?.timeoutMs, 5);
  });

  it("hooks は省略でき、空でもよい", () => {
    assert.ok(Config.safeParse(base()).success);
    assert.ok(Config.safeParse(base({ hooks: {} })).success);
  });

  it("知らない名前はエラー", () => {
    assert.match(errorOf({ reveiw: { command: ["x"] } }), /hooks\.reveiw/);
  });

  it("review の知らない項目はエラー", () => {
    assert.match(errorOf({ review: { command: ["x"], timeoutMS: 1 } }), /hooks\.review\.timeoutMS/);
  });

  it("command が空、無い、文字列、空の文字列を含むとエラー", () => {
    for (const review of [{ command: [] }, {}, { command: "x" }, { command: [""] }]) {
      assert.match(errorOf({ review }), /hooks\.review\.command|hooks\.review[\s\S]*command/);
    }
  });

  it("timeoutMs が 0 以下や整数でなければエラー", () => {
    for (const timeoutMs of [0, -1, 1.5]) assert.match(errorOf({ review: { command: ["x"], timeoutMs } }), /timeoutMs/);
  });
});

/** GitHub などは確かめないので、すぐ失敗する値にして、hooks の点検だけを見る */
async function hookChecks(command?: string[], dropped?: string[]) {
  const root = mkdtempSync(join(tmpdir(), "hook-check-"));
  const config = Config.parse({
    repo: { owner: "o", name: "r", cloneUrl: join(root, "none.git") },
    runsRoot: join(root, "runs"),
    sandbox: { cli: ["true"] },
    proposer: { command: ["true"] },
    ...(command === undefined ? {} : { hooks: { review: { command } } }),
  });
  const checks = await diagnose({ config, token: undefined, env: { ...process.env, ALIAS: "x" }, dropped });
  return { checks, hooks: checks.filter((c) => c.name.startsWith("hooks.review")) };
}

describe("起動前の点検: hooks", { concurrency: true }, () => {
  it("実行できるコマンドは OK。実行はせず、そのことを表示する", async () => {
    const hook = fakeHook();
    for (const command of [[hook.path], [relative(process.cwd(), hook.path)], ["true", "--flag"]]) {
      const { checks, hooks } = await hookChecks(command);
      assert.deepEqual(hooks.map((c) => c.level), ["ok"], formatChecks(checks));
      assert.match(hooks[0]!.detail, /実行していません|実行しません|実行はしていません/);
    }
    // --check を付けた起動もしない
    assert.deepEqual(readdirSync(hook.dir).sort(), ["hook", "mode"]);
  });

  it("見つからないコマンドは NG", async () => {
    for (const command of [["/nonexistent/hook"], ["./nonexistent-hook"], ["snpa-no-such-command-193"]]) {
      const { checks, hooks } = await hookChecks(command);
      assert.deepEqual(hooks.map((c) => c.level), ["ng"], formatChecks(checks));
    }
  });

  it("実行できないファイルと、ディレクトリは NG", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hook-bad-"));
    const file = join(dir, "no-exec");
    writeFileSync(file, "#!/bin/sh\n");
    chmodSync(file, 0o644);
    mkdirSync(join(dir, "sub"));
    for (const command of [[file], [join(dir, "sub")]]) {
      const { checks, hooks } = await hookChecks(command);
      assert.deepEqual(hooks.map((c) => c.level), ["ng"], formatChecks(checks));
    }
  });

  it("ほかの子プロセスに渡さない認証情報の別名が hook に渡るなら、認証情報の注意に書く", async () => {
    const detail = async (command?: string[]) => (await hookChecks(command, ["ALIAS"])).checks.find((c) => c.name === "認証情報")!.detail;
    assert.match(await detail(["true"]), /hooks\.review のコマンドには、ALIAS を渡します/);
    assert.doesNotMatch(await detail(), /hooks\.review/);
  });

  it("設定が無ければ、hooks の点検は出ない", async () => {
    assert.deepEqual((await hookChecks()).hooks, []);
  });
});

describe("hooks の文書", () => {
  const root = resolve(import.meta.dirname, "../../..");
  const read = (path: string) => readFileSync(join(root, path), "utf8");

  for (const path of ["docs/orchestrator.md", "packages/cli/README.md"]) {
    it(`${path} に、設定、JSON、2 回呼ばれうること、スクリプトの例がある`, () => {
      const text = read(path);
      for (const pattern of [/"?hooks"?\s*:/, /timeoutMs/, /"schemaVersion"/, /"deliveryId"/, /2 ?回/, /#!\/(usr\/)?bin\/[\s\S]*deliveryId|deliveryId[\s\S]*#!\/(usr\/)?bin\//, /別の名前/]) {
        assert.match(text, pattern);
      }
    });
  }

  for (const path of ["docs/orchestrator.md", "packages/cli/README.md"]) {
    it(`${path} に、Draft のまま呼ぶことがあり、受け手が PR の状態を確かめる必要があることがある`, () => {
      const text = read(path);
      assert.match(text, /Draft のまま[^\n]*呼|呼[^\n]*Draft のまま/);
      assert.match(text, /PR の状態を[^\n]*確かめ/);
    });
  }

  it("決定と理由が、docs/decisions/ にある", () => {
    const dir = join(root, "docs/decisions");
    assert.ok(existsSync(dir) && readdirSync(dir).some((f) => /^D193-.*\.md$/.test(f)));
  });
});
