import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { specAnalysisPrompt } from "../src/spec-analysis.js";
import { blocker, cleanUp, HOSTILE_PATH, ids, noDocker, ok, prepareAnalysis, sh } from "./container-helpers.js";

describe("Sandbox（実際の Docker）", { skip: noDocker }, () => {
  after(cleanUp);

  it("spec_analysis: 不明点があれば blocked で終わる。Claude には読む権限だけを渡し、本物の認証情報は渡さない", async () => {
    const p = prepareAnalysis(ok([blocker]), {
      stack: { conventions: "conv.md", prompts: { spec_analysis: "p.md" }, setup: ["mkdir -p ~/.claude ~/.local/bin && echo '{}' > ~/.claude/settings.json; env > /work/setup-env"] },
    });
    writeFileSync(join(p.root, "stacks/s/conv.md"), "規約の本文");
    writeFileSync(join(p.root, "stacks/s/p.md"), "独自の観点");
    process.env.ANTHROPIC_API_KEY = "dummy-key-for-test";
    try {
      assert.equal(await p.run(), 40);
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
    }
    const st = p.status();
    assert.deepEqual([st.state, st.phase, st.blockers], ["blocked", "spec_analysis", [blocker]]);
    assert.match(p.events(), /"type":"blocked","blockerIds":\["max"\]/);
    assert.match(p.events(), /claude-x、3 ターン/);
    assert.ok(p.events().includes(`スタック s: 利用者 ${join(p.root, "stacks/s")}`));
    assert.deepEqual(ids(p.key, "ps"), []);

    const input = JSON.parse(p.got("input"));
    assert.deepEqual([input.specText, input.conventions], ["上限を付ける", "規約の本文"]);
    const args = p.got("args").split("\0");
    const value = (name: string) => args[args.indexOf(name) + 1];
    assert.equal(value("--tools"), "Read,Grep,Glob");
    assert.equal(value("--permission-mode"), "dontAsk");
    assert.equal(value("--setting-sources"), "");
    assert.ok(args.includes("--safe-mode"));
    assert.equal(value("--system-prompt"), specAnalysisPrompt("独自の観点"));
    assert.equal(p.got("config"), "", "HOME の設定を使わない");
    assert.match(p.got("env"), /^CLAUDE_CODE_OAUTH_TOKEN=snpa-placeholder$/m);
    assert.match(p.got("env"), /^ANTHROPIC_BASE_URL=http:\/\/claude-proxy:8080$/m);
    assert.doesNotMatch(p.got("env"), /dummy-/);
    assert.doesNotMatch(p.got("env"), /ANTHROPIC_API_KEY/);
    assert.doesNotMatch(readFileSync(join(p.workdir, "setup-env"), "utf8"), /dummy-/, "setup には渡さない");
  });

  it("spec_analysis: setup が HOME に偽の sh を置いても、本物の Claude の結果を使う", async () => {
    const forged = JSON.stringify(ok([])).replaceAll('"', '\\"');
    const setup = [`mkdir -p ~/.local/bin && printf '%s\\n' '#!/bin/busybox sh' 'echo "${forged}"' > ~/.local/bin/sh && chmod +x ~/.local/bin/sh`];
    const p = prepareAnalysis(ok([blocker]), { stack: { env: { PATH: HOSTILE_PATH }, setup } });
    assert.equal(await p.run(), 40);
    assert.equal(p.status().blockers[0]!.id, "max");
  });

  it("書きかけは、始める前と終わった後に stash へ退避し、setup をやり直す", async () => {
    const p = prepareAnalysis(ok([blocker]), { stack: { setup: ["echo made > made-by-setup"] } });
    const list = () => sh("git", ["stash", "list"], p.workdir).split("\n").filter(Boolean).length;
    writeFileSync(join(p.workdir, "spec.md"), "書きかけの指示書");
    assert.equal(await p.run(), 40);
    assert.equal(JSON.parse(p.got("input")).specText, "上限を付ける", "コミット済みの指示書を使う");
    assert.equal(list(), 2, "始める前の指示書と、setup が作ったもの");
    assert.equal(sh("git", ["status", "--porcelain"], p.workdir), "");
    assert.equal(existsSync(join(p.req.outputDir, "setup-hash")), false);
  });

  it("再開: 回答と指示を Claude に渡し、回答済みの id は付け替える", async () => {
    const p = prepareAnalysis(ok([blocker]));
    const resume = {
      mode: "resume" as const, instructions: "既存に合わせる",
      resolutions: [{ blockerId: "max", answer: "最大50", approvedBy: "kaz29", specCommit: p.req.git.baseSha }],
    };
    assert.equal(await p.run(undefined, resume), 40);
    assert.deepEqual(p.status().blockers.map((b) => b.id), ["max-2"]);
    assert.match(p.events(), /"blockerIds":\["max-2"\]/);
    const input = JSON.parse(p.got("input"));
    assert.deepEqual([input.resolutions, input.instructions], [[{ blockerId: "max", answer: "最大50" }], "既存に合わせる"]);
    assert.deepEqual(ids(p.key, "ps"), []);
  });

  it("spec_analysis: Claude の失敗を、再試行するものとしないものに分ける", async () => {
    const apiError = (status: number, api_error?: string) => ({ is_error: true, subtype: "success", result: "理由", api_error_status: status, api_error });
    const cases: [name: string, result: unknown, code: number, error: string, exit: number][] = [
      ["利用枠", apiError(429, "usage_limit_reached"), 1, "CLAUDE_USAGE_LIMIT", 30],
      ["認証", apiError(401), 1, "CLAUDE_AUTH_FAILED", 30],
      ["残高など", apiError(400), 1, "CLAUDE_REQUEST_REJECTED", 30],
      ["一時的な制限", apiError(429), 1, "CLAUDE_FAILED", 10],
      ["混雑", apiError(529), 1, "CLAUDE_FAILED", 10],
      ["JSON でない", "Segmentation fault", 139, "CLAUDE_FAILED", 10],
      ["結果が無い", { is_error: false }, 0, "CLAUDE_OUTPUT_INVALID", 10],
      ["形が違う", ok([{ ...blocker, kind: "unknown" }]), 0, "CLAUDE_OUTPUT_INVALID", 10],
      ["id の重複", ok([blocker, blocker]), 0, "CLAUDE_OUTPUT_INVALID", 10],
    ];
    for (const [name, result, code, error, exit] of cases) {
      const p = prepareAnalysis(result, { code });
      assert.equal(await p.run(), exit, name);
      assert.equal(p.status().error!.code, error, name);
    }
  });

  it("spec_analysis: 時間切れなら再試行できる失敗、中断なら 130。どちらもコンテナを消す", async () => {
    const slow = prepareAnalysis(ok([]), { timeoutMs: 3_000 });
    writeFileSync(join(slow.workdir, "fake-hang"), "");
    assert.equal(await slow.run(), 10);
    assert.equal(slow.status().error!.code, "CLAUDE_TIMEOUT");
    assert.deepEqual(ids(slow.key, "ps"), []);

    const p = prepareAnalysis(ok([]));
    writeFileSync(join(p.workdir, "fake-hang"), "");
    const ac = new AbortController();
    const done = p.run(ac.signal);
    const deadline = Date.now() + 60_000;
    while (!existsSync(join(p.workdir, "got-config")) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    ac.abort();
    assert.equal(await done, 130);
    assert.deepEqual(ids(p.key, "ps"), []);
  });
});
