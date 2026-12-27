import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { RunRequest, readStatus, writeStatusAtomic } from "@agent-sandbox/common";
import { cleanRun, RunActiveError } from "../src/clean.js";
import { cacheVolume, mountArg, runKey, Sandbox } from "../src/container.js";
import { containerFlow } from "../src/container-flow.js";
import { ensureImage, type ImageRequest } from "../src/image.js";
import { executeRun } from "../src/run.js";
import { checkResolutions, readSpec, renameAnswered, specAnalysisPrompt } from "../src/spec-analysis.js";
import { Stack } from "../src/stack.js";
import { expandDepDirs, inspectClone, setupHash } from "../src/workspace.js";

const IMAGE = "alpine:3.22";
/** 受け取ったものを /work に記録し、fake.json の内容を返す偽の Claude */
const FAKE_IMAGE = `asbx-test-claude:${process.pid}`;
const FAKE_DOCKERFILE = `FROM ${IMAGE}
RUN printf '%s\\n' '#!/bin/sh' 'cat > /work/got-input' 'printf "%s\\0" "$@" > /work/got-args' 'env > /work/got-env' 'ls -A "$CLAUDE_CONFIG_DIR" > /work/got-config' '[ -e /work/fake-hang ] && sleep 300' 'cat /work/fake.json' 'exit "$(cat /work/fake-code)"' > /usr/local/bin/claude && chmod 755 /usr/local/bin/claude
`;
// 本物の認証情報をテストのコンテナに渡さない
delete process.env.ANTHROPIC_API_KEY;
process.env.CLAUDE_CODE_OAUTH_TOKEN = "dummy-token-for-test";
for (const who of ["AUTHOR", "COMMITTER"]) Object.assign(process.env, { [`GIT_${who}_NAME`]: "t", [`GIT_${who}_EMAIL`]: "t@t" });
const sh = (cmd: string, args: string[], cwd?: string) => execFileSync(cmd, args, { cwd, encoding: "utf8" }).trim();
/** 指示書はコミット済みで、偽の Claude が使うファイルは無視される状態にする */
function commitAll(workdir: string) {
  writeFileSync(join(workdir, ".git/info/exclude"), "/got-*\n/fake*\n/setup-env\n/started\n");
  sh("git", ["add", "."], workdir);
  sh("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "spec"], workdir);
}
const tmp = () => mkdtempSync(join(tmpdir(), "container-"));

function clone(origin?: string) {
  const root = tmp();
  const workdir = join(root, "work");
  sh("git", ["init", "-q", "-b", "ai/issue-1", workdir]);
  sh("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init"], workdir);
  if (origin) sh("git", ["remote", "add", "origin", origin], workdir);
  mkdirSync(join(root, "out"));
  const req = RunRequest.parse({
    schemaVersion: 1, runId: "issue-1", issue: { id: "1", title: "t" }, specPath: "spec.md", stack: "s", maxLoops: 3,
    outputDir: join(root, "out"), workdir, git: { branch: "ai/issue-1", baseSha: sh("git", ["rev-parse", "HEAD"], workdir) },
  });
  return { root, workdir, req };
}
const failsWith = (code: string) => (e: unknown) => (e as { code?: string }).code === code;

describe("expandDepDirs", () => {
  it("途中の * を展開し、末尾はまだ無くてもよい。リンクと隠しディレクトリは対象にしない", () => {
    const d = tmp();
    for (const p of ["packages/b", "packages/a/node_modules", "packages/.x"]) mkdirSync(join(d, p), { recursive: true });
    writeFileSync(join(d, "packages/file"), "");
    symlinkSync(tmpdir(), join(d, "packages/link"));
    assert.deepEqual(expandDepDirs(d, ["node_modules", "packages/*/node_modules", "none/vendor", "packages/a/node_modules"]), [
      "node_modules", "packages/a/node_modules", "packages/b/node_modules",
    ]);
  });
  it("リンクやファイルには重ねない", () => {
    const d = tmp();
    symlinkSync(tmpdir(), join(d, "link"));
    writeFileSync(join(d, "file"), "");
    for (const p of ["link", "link/node_modules", "file"]) assert.throws(() => expandDepDirs(d, [p]), failsWith("DEP_DIR_INVALID"), p);
  });
});

describe("setupHash", () => {
  it("ロックファイルの内容と設定で変わり、リンク先の内容は読まない", () => {
    const d = tmp();
    const hash = (rest: unknown = 1) => setupHash(d, ["lock"], rest);
    const none = hash();
    writeFileSync(join(d, "lock"), "a");
    const a = hash();
    assert.notEqual(a, none);
    assert.notEqual(hash(2), a);
    writeFileSync(join(d, "lock"), "b");
    assert.notEqual(hash(), a);
    symlinkSync("/dev/zero", join(d, "zero"));
    assert.equal(setupHash(d, ["zero"], 1).length, 64);
  });
});

describe("inspectClone", () => {
  it("認証情報を含む clone は使わず、メッセージにも出さない", () => {
    for (const url of ["https://user:pw12345@example.com/r.git", "https://tok12345@example.com/r.git"]) {
      assert.throws(() => inspectClone(clone(url).workdir), (e: Error) => failsWith("CREDENTIAL_IN_CLONE")(e) && !/12345/.test(e.message));
    }
    const c = clone("https://example.com/r.git");
    sh("git", ["config", "http.https://example.com/.extraheader", "AUTHORIZATION: basic x"], c.workdir);
    assert.throws(() => inspectClone(c.workdir), failsWith("CREDENTIAL_IN_CLONE"));
  });
  it("リポジトリを origin で見分ける", () => {
    assert.equal(inspectClone(clone("https://example.com/r.git").workdir), "https://example.com/r");
    assert.equal(inspectClone(clone("git@example.com:o/r.git").workdir), "git@example.com:o/r");
  });
});

describe("名前とマウントの引数", () => {
  it("runId が同じでも出力先が違えば別。キャッシュはリポジトリとスタックの組ごと", () => {
    assert.notEqual(runKey(clone().req.outputDir), runKey(clone().req.outputDir));
    assert.equal(new Set([cacheVolume("a", "x"), cacheVolume("b", "x"), cacheVolume("a", "y")]).size, 3);
    assert.equal(cacheVolume("a", "x"), cacheVolume("a", "x"));
  });
  it("パスのカンマや引用符で、マウントの項目を足せない", () => {
    assert.equal(mountArg({ type: "bind", source: '/a,readonly"b', target: "/w", readonly: true }), 'type=bind,"source=/a,readonly""b",target=/w,readonly');
  });
});

describe("readSpec", () => {
  it("workdir の中のファイルだけを読む", () => {
    const { root, workdir, req } = clone();
    writeFileSync(join(root, "outside.md"), "secret");
    writeFileSync(join(workdir, "spec.md"), "仕様");
    writeFileSync(join(workdir, "empty.md"), "\n");
    symlinkSync(join(root, "outside.md"), join(workdir, "link.md"));
    symlinkSync(root, join(workdir, "dir"));
    assert.equal(readSpec(req), "仕様");
    assert.equal(readSpec({ ...req, specPath: join(workdir, "spec.md") }), "仕様");
    for (const specPath of ["../outside.md", join(root, "outside.md"), "link.md", "dir/outside.md", "none.md", "empty.md", "."]) {
      assert.throws(() => readSpec({ ...req, specPath }), failsWith("SPEC_INVALID"), specPath);
    }
  });
});

describe("再開（resolutions）", () => {
  const resolution = (blockerId: string, answer: string, specCommit?: string) => ({ blockerId, answer, approvedBy: "kaz29", specCommit });

  it("回答のコミットが履歴にあるか、文面が仕様に残っていれば続ける。どちらも無ければ止める", () => {
    const { workdir, req } = clone();
    const commit = (m: string) => {
      sh("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", m], workdir);
      return sh("git", ["rev-parse", "HEAD"], workdir).slice(0, 12);
    };
    const applied = commit("applied");
    const dropped = commit("dropped");
    sh("git", ["reset", "-q", "--hard", applied], workdir);
    const check = (spec: string, ...resolutions: ReturnType<typeof resolution>[]) => {
      const warnings: string[] = [];
      checkResolutions({ ...req, resolutions }, spec, (m) => warnings.push(m));
      return warnings;
    };
    assert.deepEqual(check("書き直した仕様", resolution("a", "最大50", applied), resolution("b", "x")), []);
    for (const sha of [dropped, "0123456789ab"]) {
      assert.match(check("上限は最大50", resolution("a", "最大50", sha))[0]!, new RegExp(`a（${sha}）`));
      assert.throws(
        () => check("上限は未定", resolution("ok", "y", applied), resolution("a", "最大50", sha)),
        (e: Error) => failsWith("SPEC_NOT_APPLIED")(e) && e.message.includes(`a（${sha}）`) && !e.message.includes("ok（"),
      );
    }
  });

  it("回答済みの id が再び使われたら、他と重ならない番号を付ける", () => {
    const b = (id: string) => ({ id, kind: "other" as const, question: "q", evidence: "", impact: "", options: [] });
    const rename = (ids: string[], answered: string[]) => renameAnswered(ids.map(b), answered.map((id) => resolution(id, "x"))).map((r) => r.id);
    assert.deepEqual(rename(["max", "new"], ["max"]), ["max-2", "new"]);
    assert.deepEqual(rename(["max", "max-3"], ["max", "max-2"]), ["max-4", "max-3"]);
    assert.deepEqual(rename(["max"], []), ["max"]);
  });
});

const hasDocker = spawnSync("docker", ["version"], { stdio: "ignore" }).status === 0;
// CI で気づかないうちに省かれないよう、CI では Docker が無ければ失敗させる
describe("Sandbox（実際の Docker）", { skip: !hasDocker && !process.env.CI ? "Docker がありません" : false }, () => {
  const keys: string[] = [];
  const caches: string[] = [];
  const ids = (key: string, what: "ps" | "volume" | "network") =>
    sh("docker", what === "ps" ? ["ps", "-aq", "--filter", `label=agent-sandbox.run=${key}`] : [what, "ls", "-q", "--filter", `label=agent-sandbox.run=${key}`]).split("\n").filter(Boolean);

  after(() => {
    for (const key of keys) {
      const c = ids(key, "ps");
      if (c.length) sh("docker", ["rm", "-f", ...c]);
      const n = ids(key, "network");
      if (n.length) sh("docker", ["network", "rm", ...n]);
      const v = ids(key, "volume");
      if (v.length) sh("docker", ["volume", "rm", ...v]);
    }
    for (const c of caches) spawnSync("docker", ["volume", "rm", c], { stdio: "ignore" });
    spawnSync("docker", ["rmi", FAKE_IMAGE], { stdio: "ignore" });
  });

  function prepare(over: Record<string, unknown> = {}) {
    const c = clone();
    const key = runKey(c.req.outputDir);
    keys.push(key);
    caches.push(cacheVolume(inspectClone(c.workdir), "s"));
    writeFileSync(join(c.workdir, "lock"), "1");
    const def = { image: IMAGE, test: "true", setup: ["echo run >> /cache/setups"], lockfiles: ["lock"], depDirs: ["node_modules"], ...over };
    const logs: string[] = [];
    // Claude CLI の追加は時間がかかるので、元のイメージのまま使う
    const prepareImage = async (r: ImageRequest) => (await ensureImage(r.base, r), r.base);
    const start = (signal = new AbortController().signal) =>
      Sandbox.start({ req: c.req, stack: Stack.parse(def), auth: "CLAUDE_CODE_OAUTH_TOKEN", signal, onLine: () => {}, log: (m) => logs.push(m), prepareImage });
    const stacksDir = join(c.root, "stacks");
    mkdirSync(join(stacksDir, "s"), { recursive: true });
    writeFileSync(join(stacksDir, "s", "stack.yaml"), JSON.stringify(def)); // JSON は YAML としても読める
    const flow = containerFlow({ stacksDir, onLine: () => {}, prepareImage });
    return { ...c, key, logs, start, flow };
  }

  it("ホストの UID で動き、作業ファイルと volume には書け、.git には書けない", async () => {
    const p = prepare();
    const s = await p.start();
    const r = await s.exec("id -u; touch new node_modules/x /cache/x $HOME/x && echo ok; echo evil > .git/hooks/pre-commit; echo x >> .git/config; mv .git g; grep CapEff /proc/self/status");
    assert.match(r.tail, new RegExp(`^${process.getuid!()}$`, "m"));
    assert.match(r.tail, /^ok$/m);
    assert.match(r.tail, /CapEff:\s+0+$/m);
    assert.equal(existsSync(join(p.workdir, ".git/hooks/pre-commit")), false);
    assert.ok(existsSync(join(p.workdir, ".git/HEAD")));
    assert.ok(existsSync(join(p.workdir, "new")));
    assert.equal(existsSync(join(p.workdir, "node_modules/x")), false, "依存は volume に置く");
    await s.remove();
    assert.deepEqual(ids(p.key, "ps"), []);
  });

  it("環境変数は指定したコマンドにだけ渡す", async () => {
    const p = prepare();
    const s = await p.start();
    assert.equal((await s.exec("echo [$ASBX_TEST_VALUE]", { env: { ASBX_TEST_VALUE: "v1" } })).tail, "[v1]");
    assert.equal((await s.exec("echo [$ASBX_TEST_VALUE]")).tail, "[]");
    await s.remove();
  });

  it("中継: 作業用コンテナから届き、許した要求だけを通す。本物の認証情報は docker inspect にも出ず、標準入力が閉じたら終わる", async () => {
    const p = prepare();
    const s = await p.start();
    const r = await s.exec("wget -S -O- http://claude-proxy:8080/v1/models 2>&1; env");
    assert.match(r.tail, /403 Forbidden/);
    assert.doesNotMatch(r.tail, /dummy-token/);
    const all = ids(p.key, "ps");
    assert.equal(all.length, 2);
    assert.doesNotMatch(sh("docker", ["inspect", ...all]), /dummy-token/);
    const proxy = `asbx-proxy-${p.key}`;
    const state = () => sh("docker", ["inspect", "--format", "{{.State.Running}}", proxy]);
    assert.equal(state(), "true");
    (s as unknown as { stopProxy: () => void }).stopProxy(); // CLI が落ちたときと同じく、標準入力を閉じる
    const deadline = Date.now() + 10_000;
    while (state() === "true" && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    assert.equal(state(), "false");
    await s.remove();
    assert.deepEqual([ids(p.key, "ps"), ids(p.key, "network")], [[], []]);
  });

  it("setup はロックファイルが変わったときと volume が消えたときだけやり直す。残ったコンテナは次の起動で消す", async () => {
    const p = prepare();
    const setups = async (s: Sandbox) => (await s.exec("wc -l < /cache/setups")).tail.trim();
    const first = await p.start();
    await first.exec("touch node_modules/kept");
    const second = await p.start(); // first を消さずに起動する
    assert.equal(ids(p.key, "ps").length, 2, "作業用と中継用");
    assert.equal(await setups(second), "1");
    assert.equal((await second.exec("test -e node_modules/kept")).code, 0, "依存を引き継ぐ");
    writeFileSync(join(p.workdir, "lock"), "2");
    const third = await p.start();
    assert.equal(await setups(third), "2");
    await third.remove();
    const deps = ids(p.key, "volume").filter((v) => v.startsWith("asbx-deps-"));
    assert.equal(deps.length, 1);
    sh("docker", ["volume", "rm", ...deps]);
    const fourth = await p.start();
    assert.equal(await setups(fourth), "3");
    await fourth.remove();
  });

  it("setup が失敗したらコンテナを消し、次回やり直す", async () => {
    const p = prepare({ setup: ["echo boom; exit 3"] });
    for (let i = 0; i < 2; i++) {
      await assert.rejects(p.start(), (e: Error) => failsWith("SETUP_FAILED")(e) && /boom/.test(e.message));
      assert.deepEqual(ids(p.key, "ps"), []);
    }
  });

  it("clean: コンテナと専用 volume だけを消し、他の run と共通キャッシュは残す。実行中なら消さない", async () => {
    const p = prepare();
    const other = prepare();
    await Promise.all([p.start(), other.start().then((s) => s.remove())]); // p のコンテナは残っている
    await executeRun(p.req, { flow: async () => ({ state: "succeeded" }) });
    const done = readStatus(p.req.outputDir)!;
    writeStatusAtomic(p.req.outputDir, { ...done, state: "running", heartbeatAt: new Date().toISOString() });
    await assert.rejects(cleanRun(p.req.outputDir), RunActiveError);
    assert.equal(ids(p.key, "volume").length, 2);

    writeStatusAtomic(p.req.outputDir, { ...done, state: "running", heartbeatAt: new Date(Date.now() - 10 * 60_000).toISOString() });
    assert.equal(await cleanRun(p.req.outputDir), 2, "依存と HOME");
    assert.deepEqual([ids(p.key, "ps"), ids(p.key, "network"), ids(p.key, "volume")], [[], [], []]);
    assert.equal(ids(other.key, "volume").length, 2);
    sh("docker", ["volume", "inspect", cacheVolume(inspectClone(p.workdir), "s")]);
    assert.equal(await cleanRun(p.req.outputDir), 0, "何も無くても失敗しない");
  });

  /** 偽の Claude で run 全体を実行する */
  function prepareAnalysis(result: unknown, { code = 0, stack = {}, timeoutMs = 60_000 }: { code?: number; stack?: Record<string, unknown>; timeoutMs?: number } = {}) {
    const p = prepare(stack);
    execFileSync("docker", ["build", "-q", "-t", FAKE_IMAGE, "-"], { input: FAKE_DOCKERFILE });
    writeFileSync(join(p.workdir, "spec.md"), "上限を付ける");
    commitAll(p.workdir);
    writeFileSync(join(p.workdir, "fake.json"), typeof result === "string" ? result : JSON.stringify(result));
    writeFileSync(join(p.workdir, "fake-code"), String(code));
    const flow = containerFlow({ stacksDir: join(p.root, "stacks"), onLine: () => {}, prepareImage: async () => FAKE_IMAGE, claudeTimeoutMs: timeoutMs });
    return {
      ...p,
      run: (signal?: AbortSignal, over: Partial<RunRequest> = {}) => executeRun({ ...p.req, ...over }, { flow, signal }),
      status: () => readStatus(p.req.outputDir)!,
      got: (name: string) => readFileSync(join(p.workdir, `got-${name}`), "utf8"),
      events: () => readFileSync(join(p.req.outputDir, "events.jsonl"), "utf8"),
    };
  }
  const ok = (blockers: unknown) => ({ is_error: false, subtype: "success", structured_output: { blockers }, num_turns: 3, total_cost_usd: 0.01, modelUsage: { "claude-x": {} } });
  const blocker = { id: "max", kind: "spec_ambiguity", question: "上限は?", evidence: "spec.md", impact: "作り直し", options: [{ label: "10", description: "十件" }] };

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
    assert.match(p.got("env"), /^CLAUDE_CODE_OAUTH_TOKEN=asbx-placeholder$/m);
    assert.match(p.got("env"), /^ANTHROPIC_BASE_URL=http:\/\/claude-proxy:8080$/m);
    assert.doesNotMatch(p.got("env"), /dummy-/);
    assert.doesNotMatch(p.got("env"), /ANTHROPIC_API_KEY/);
    assert.doesNotMatch(readFileSync(join(p.workdir, "setup-env"), "utf8"), /dummy-/, "setup には渡さない");
  });

  it("書きかけは、始める前と終わった後に stash へ退避し、setup をやり直す", async () => {
    const p = prepareAnalysis(ok([]), { stack: { setup: ["echo made > made-by-setup"] } });
    const list = () => sh("git", ["stash", "list"], p.workdir).split("\n").filter(Boolean).length;
    writeFileSync(join(p.workdir, "spec.md"), "書きかけの指示書");
    assert.equal(await p.run(), 30);
    assert.equal(p.status().error!.code, "NOT_IMPLEMENTED");
    assert.equal(JSON.parse(p.got("input")).specText, "上限を付ける", "コミット済みの指示書を使う");
    assert.equal(list(), 2, "始める前の指示書と、setup が作ったもの");
    assert.equal(sh("git", ["status", "--porcelain"], p.workdir), "");
    assert.equal(existsSync(join(p.req.outputDir, "setup-hash")), false);
  });

  it("spec_analysis: 不明点が無ければ、未実装の失敗で終わり、コンテナを残さない", async () => {
    const p = prepareAnalysis(ok([]));
    assert.equal(await p.run(), 30);
    assert.equal(p.status().error!.code, "NOT_IMPLEMENTED");
    assert.match(p.events(), /"type":"phase_finished","phase":"spec_analysis","loop":0,"ok":true/);
    assert.deepEqual(ids(p.key, "ps"), []);
  });

  it("再開: 回答と指示を Claude に渡し、回答済みの id は付け替える。ループの途中からなら仕様分析を省く", async () => {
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

    rmSync(join(p.workdir, "got-input"));
    assert.equal(await p.run(undefined, { ...resume, loopStart: 2 }), 30);
    assert.deepEqual([p.status().error!.code, p.status().loop.current], ["NOT_IMPLEMENTED", 2]);
    assert.equal(existsSync(join(p.workdir, "got-input")), false, "Claude を呼ばない");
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

  it("認証情報か指示書が無ければ、コンテナを用意せずに終わる", async () => {
    const p = prepare();
    assert.equal(await executeRun(p.req, { flow: p.flow }), 30);
    assert.equal(readStatus(p.req.outputDir)!.error!.code, "SPEC_INVALID");
    const token = process.env.CLAUDE_CODE_OAUTH_TOKEN;
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    try {
      assert.equal(await executeRun(p.req, { flow: p.flow }), 30);
    } finally {
      process.env.CLAUDE_CODE_OAUTH_TOKEN = token;
    }
    assert.equal(readStatus(p.req.outputDir)!.error!.code, "AUTH_MISSING");
    assert.deepEqual(ids(p.key, "volume"), []);
  });

  it("run 全体: setup の途中で中断すると、コンテナを消して 130 で終わる", async () => {
    const p = prepare({ setup: ["touch started; sleep 300"] });
    writeFileSync(join(p.workdir, "spec.md"), "仕様");
    commitAll(p.workdir);
    const ac = new AbortController();
    const done = executeRun(p.req, { flow: p.flow, signal: ac.signal });
    const deadline = Date.now() + 60_000;
    while (!existsSync(join(p.workdir, "started")) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    const at = Date.now();
    ac.abort();
    assert.equal(await done, 130);
    assert.ok(Date.now() - at < 8_000);
    assert.deepEqual(ids(p.key, "ps"), []);
  });
});
