import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { writeClosed, writeDraft, writeReceipt, writeReply, writeStop } from "@snpa/common";
import { parse } from "yaml";
import { body, setup, type Setup } from "./helpers.js";
import { assertEnglish, initTarget, snpa, start, tmp } from "./i18n-helpers.js";
import { fakeGitHub, project, projectsRoot, writeConfig } from "./projects-helpers.js";

/* SNPA_LANG=en の別プロセスで、snpa 自身の文に日本語が出ないこと（docs/specs/issue-174.md） */

type Result = Awaited<ReturnType<typeof snpa>>;
/** 英語で、終了コードが code */
const check = (r: Result, code: number, ...data: string[]) => {
  assert.equal(r.code, code, r.all);
  assertEnglish(r.all, ...data);
  return r.all;
};

const valid = (root: string, over: Record<string, unknown> = {}) => ({
  repo: { owner: "o", name: "r", cloneUrl: join(root, "none.git") },
  runsRoot: join(root, "runs"),
  proposer: { command: ["true"] },
  ...over,
});
const configFile = (config: unknown) => {
  const path = join(tmp(), "config.yaml");
  writeFileSync(path, typeof config === "string" ? config : JSON.stringify(config));
  return path;
};
const TOKEN = { GITHUB_TOKEN: "dummy" };

describe("start のヘルプとエラー（英語）", { concurrency: 4 }, () => {
  it("使い方の誤り", async () => {
    for (const args of [["--bogus"], ["--json", "--check"], ["--all", "-f", "x"], ["--all", "--max-runs", "0"], ["--max-runs", "2"], ["a", "b"]]) {
      assert.match(check(await snpa(["start", ...args]), 2), /usage: snpa start/, args.join(" "));
    }
  });

  it("既定の設定が無い、追跡されている、リポジトリの外", async () => {
    check(await snpa(["start"], { cwd: tmp() }), 2);
    const p = initTarget();
    check(await snpa(["start"], { cwd: p.work, env: p.env }), 2);
    mkdirSync(join(p.work, ".snpa"));
    writeFileSync(join(p.work, ".snpa/config.yaml"), "{}");
    p.git(p.work, "add", "-f", ".snpa/config.yaml");
    assert.match(check(await snpa(["start"], { cwd: p.work, env: p.env }), 2), /git rm --cached/);
  });

  it("読めない設定、足りない認証情報と proposer、廃止した proposer", async () => {
    const root = tmp();
    const cases: [unknown, Record<string, string | undefined>][] = [
      ["a: [", TOKEN],
      [valid(root), { GITHUB_TOKEN: undefined }],
      [valid(root, { proposer: undefined }), TOKEN],
      [valid(root, { proposer: { command: ["snpa", "propose", "copilot"] } }), TOKEN],
      [valid(root, { auth: { githubTokenEnv: "SNPA_TEST_NOT_SET" } }), TOKEN],
    ];
    for (const [config, env] of cases) check(await snpa(["start", "-f", configFile(config)], { env }), 2);
  });

  it("設定の検証の文（hooks を含む）", async () => {
    const root = tmp();
    const out = check(await snpa(["start", "-f", configFile(valid(root, {
      unknownTop: 1,
      labels: { redy: "x" },
      sandbox: { command: ["x"], cleanCommand: ["x"], cli: "snpa" },
      hooks: { reveiw: {}, review: { command: ["x"], timeout: 1 } },
      auth: { githubTokenEnv: "ghp-value", claudeOauthTokenEnv: "A", anthropicApiKeyEnv: "B", extra: 1 },
      approvers: ["a"],
    }))], { env: TOKEN }), 2);
    for (const word of ["unknownTop", "labels.redy", "sandbox.command", "sandbox.cli", "hooks.reveiw", "hooks.review.timeout", "approvers"]) assert.ok(out.includes(word), `${word}:\n${out}`);
    check(await snpa(["start", "-f", configFile(valid(root, { auth: { claudeOauthTokenEnv: "A", anthropicApiKeyEnv: "B" } }))], { env: TOKEN }), 2);
  });

  it("--all の置き場とプロジェクトの誤り", async () => {
    const empty = tmp();
    for (const dir of [empty, join(empty, "none")]) check(await snpa(["start", "--all", "--projects-dir", dir], { env: TOKEN }), 2);
    const dir = projectsRoot();
    const shared = tmp();
    writeConfig(dir, "a", valid(shared));
    writeConfig(dir, "b", valid(shared));
    writeConfig(dir, "c", valid(shared, { runsRoot: "relative", repo: { owner: "o", name: "c", cloneUrl: "x", apiBase: "https://ghe.example.com/api/v3" } }));
    writeConfig(dir, "d", valid(shared, { proposer: undefined, auth: { githubTokenEnv: "SNPA_TEST_NOT_SET" } }));
    mkdirSync(join(dir, "e"));
    check(await snpa(["start", "--all", "--projects-dir", dir], { env: { GITHUB_TOKEN: undefined } }), 2);
  });
});

/** doctor が注意を 1 行出して通る偽の sandbox CLI */
const doctor = (root: string, code = 0) => {
  const cli = join(root, "doctor.mjs");
  writeFileSync(cli, `console.log("WARN from doctor"); process.exit(${code});`);
  return [process.execPath, cli];
};
const PROPOSER = [process.execPath, "-e", "0", "--"];

describe("start --check（英語）", { concurrency: 4 }, () => {
  it("点検の結果と、まとめの行", async () => {
    const gh = await fakeGitHub();
    const s = setup();
    gh.repos.set("r", s);
    const repo = { ...s.config.repo, apiBase: gh.apiBase };
    mkdirSync(join(s.root, "runs"));
    const ok = valid(s.root, { repo, sandbox: { cli: doctor(s.root) }, proposer: { command: PROPOSER }, hooks: { review: { command: [process.execPath] } } });
    const out = check(await snpa(["start", "--check", "-f", configFile(ok)], { env: TOKEN }), 0);
    assert.match(out, /^OK {2}/m);
    assert.match(out, /^WARN /m);

    const ng = valid(s.root, {
      repo: { ...repo, baseBranch: "develop" }, runsRoot: join(s.root, "missing", "runs"),
      sandbox: { cli: [join(s.root, "no-cli")] }, proposer: undefined, hooks: { review: { command: ["no-such-command"] } },
      auth: { claudeOauthTokenEnv: "SNPA_TEST_NOT_SET" },
    });
    assert.match(check(await snpa(["start", "--check", "-f", configFile(ng)], { env: { GITHUB_TOKEN: undefined } }), 1), /^NG {2}/m);

    const notExecutable = join(s.root, "hook.sh");
    writeFileSync(notExecutable, "");
    chmodSync(notExecutable, 0o644);
    const more = valid(s.root, {
      repo: { ...repo, cloneUrl: "https://user:pw@example.invalid/r.git" },
      sandbox: { cli: doctor(s.root, 1) }, proposer: { command: [join(s.root, "no-proposer")] }, hooks: { review: { command: [notExecutable] } },
    });
    check(await snpa(["start", "--check", "-f", configFile(more)], { env: TOKEN }), 1);

    gh.respond = () => ({ status: 401 });
    check(await snpa(["start", "--check", "-f", configFile(ok)], { env: TOKEN }), 1);
  });

  it("--all は、プロジェクトごとの見出しと結果", async () => {
    const gh = await fakeGitHub();
    const dir = projectsRoot();
    const root = tmp();
    project(dir, gh, "order-api", { file: { sandbox: { cli: doctor(root) }, proposer: { command: PROPOSER } } });
    const r = await snpa(["start", "--all", "--check", "--projects-dir", dir], { env: TOKEN });
    assert.match(check(r, r.code!), /== order-api/);
  });
});

describe("start の端末向けの表示（英語）", () => {
  const TTY = "--import=data:text/javascript,process.stdout.isTTY=true";

  it("待ち始め、開始、停止、完了、終了と、二重起動のエラー", { timeout: 90_000 }, async () => {
    const gh = await fakeGitHub();
    const dir = projectsRoot();
    const { s } = project(dir, gh, "order-api");
    for (const [number, title] of [[1, "[ok]"], [2, "[blocked]"]] as const) s.tracker.add({ number, title, body, labels: ["ai:ready"] });
    const p = start(["start", "--all", "--projects-dir", dir], { env: { ...TOKEN, NODE_OPTIONS: TTY } });
    await p.until((o) => o.includes("https://example.test/pull/1") && o.includes("snpa reply "), "完了と停止の表示", 60_000);

    const second = await snpa(["start", "--all", "--projects-dir", dir], { env: TOKEN });
    check(second, 1);

    p.child.kill("SIGTERM");
    const r = await p.done;
    // ページサイズ…は偽 sandbox の書いた質問
    check(r, 0, "ページサイズの上限と既定値が指示書に無い。");
    assert.ok(r.out.includes("SIGTERM"), r.all);
    for (const raw of ["waiting for issues", "run started", "run succeeded", "stopped; waiting for human", "stopping children"]) assert.ok(!r.out.includes(raw), `${raw}:\n${r.out}`);
  });
});

describe("init（英語）", { concurrency: 4 }, () => {
  it("ヘルプと、引数の誤り", async () => {
    assert.match(check(await snpa(["init", "--help"]), 0), /usage: snpa init/);
    for (const args of [["--bogus"], ["--project", "-f", "x"], ["--projects-dir", "x"], ["extra"], ["--project", "a", "b"], ["--stack", " "]]) {
      assert.match(check(await snpa(["init", ...args]), 2), /usage: snpa init/, args.join(" "));
    }
  });

  it("対象リポジトリを読めないときのエラー", async () => {
    check(await snpa(["init"], { cwd: tmp() }), 1);
    for (const origin of [null, "https://user:secret@github.com/o/r.git", "https://gitlab.com/o/r.git", "https://github.com/only", "https://github.com/o/r.git?x=1", "https://github.com/octo/missing.git"]) {
      const p = initTarget({ origin });
      // 手元に無いリモートには、つながずに失敗させる
      check(await snpa(["init"], { cwd: p.work, env: { ...p.env, GIT_ALLOW_PROTOCOL: "file" } }), 1);
    }
    for (const name of [".hidden", "a/b"]) {
      const p = initTarget();
      check(await snpa(["init", "--project", name, "--projects-dir", join(p.root, "projects")], { cwd: p.work, env: p.env }), 1);
    }
  });

  /** コメントを除いた中身が同じで、英語の方のコメントに日本語が無いことを確かめる。利用者の値（パス、名前）は ASCII にしてある */
  const assertConfig = (path: string, jaPath: string, root: string, jaRoot: string) => {
    const en = readFileSync(path, "utf8");
    const ja = readFileSync(jaPath, "utf8");
    assertEnglish(en);
    assert.deepEqual(parse(en.replaceAll(root, "ROOT")), parse(ja.replaceAll(jaRoot, "ROOT")));
    assert.equal(en.split("\n").length, ja.split("\n").length);
    assert.equal(en.match(/#/g)?.length, ja.match(/#/g)?.length, "コメントの数");
  };

  for (const project of [false, true]) {
    const name = project ? "--project あり" : "--project なし";
    it(`${name}: 表示と、書き出す config.yaml のコメントを英語にする`, async () => {
      const run = async (lang: "ja" | "en", userName: boolean) => {
        const p = initTarget({ userName });
        const dir = join(p.root, "projects");
        const args = ["init", "--stack", "node-pnpm", ...(project ? ["--project", "--projects-dir", dir] : [])];
        const r = await snpa(args, { cwd: p.work, env: p.env, lang });
        assert.equal(r.code, 0, r.all);
        const path = project ? join(dir, "demo", "config.yaml") : join(p.work, ".snpa/config.yaml");
        return { p, args, r, path };
      };
      for (const userName of [true, false]) {
        const en = await run("en", userName);
        check(en.r, 0);
        const ja = await run("ja", userName);
        assertConfig(en.path, ja.path, en.p.root, ja.p.root);

        // 作成済みの設定は、言語を切り替えても書き換えない
        const before = readFileSync(ja.path, "utf8");
        check(await snpa(ja.args, { cwd: ja.p.work, env: ja.p.env }), 1);
        assert.equal(readFileSync(ja.path, "utf8"), before);
      }
    });
  }

  it("Git に無視されない場所と、前の設定があるときの注意", async () => {
    const p = initTarget();
    check(await snpa(["init", "-f", join(p.work, "snpa.yaml")], { cwd: p.work, env: p.env }), 0);
    assert.ok(existsSync(join(p.work, "snpa.yaml")));
    mkdirSync(join(p.work, ".snpa"), { recursive: true });
    writeFileSync(join(p.work, ".snpa/config.yaml"), "{}");
    check(await snpa(["init", "--project", "--projects-dir", join(p.root, "projects")], { cwd: p.work, env: p.env }), 0);
  });
});

const now = () => new Date().toISOString();
const blocker = { id: "b1", kind: "other" as const, question: "What is the limit?", evidence: "spec", impact: "tests", options: [{ label: "100", description: "same as API" }] };
function stop(root: string, runId: string, { kind = "blocked" as "blocked" | "failed", actions = ["resume", "abort"] as ("resume" | "abort")[], blockers = [blocker] } = {}) {
  return writeStop(join(root, runId), { runId, createdAt: now(), kind, message: "stopped here", allowedActions: actions, blockers: kind === "blocked" ? blockers : [] });
}
const draft = (root: string, runId: string) =>
  writeDraft(join(root, runId), { stopId: "001", createdAt: now(), proposals: [{ blockerId: "b1", answer: "50", rationale: "a guess" }] });
const answer = (root: string, runId: string) =>
  writeReply(join(root, runId), { runId, createdAt: now(), stopId: "001", action: "resume", answers: [{ blockerId: "b1", answer: "50" }], repliedBy: "kaz29" });

describe("reply（英語）", { concurrency: 4 }, () => {
  it("ヘルプと、使い方の誤り", async () => {
    assert.match(check(await snpa(["reply", "--help"]), 0), /usage:/);
    const root = tmp();
    for (const args of [[], ["--bogus"], [root, "--projects-dir", "x"], ["--all", root], [root, "issue-1", "retry"], ["--all", "--projects-dir", join(root, "none")]]) {
      const r = await snpa(["reply", ...args]);
      // --all の置き場の誤りは、packages/cli が作る文（#173）
      if (args.includes(join(root, "none"))) continue;
      check(r, 1);
    }
    const projects = projectsRoot();
    writeConfig(projects, "a", valid(root));
    check(await snpa(["reply", projects]), 1);
    check(await snpa(["watch", projects]), 1);
  });

  it("一覧: 停止、質問、回答案、回答の状態、答えるコマンド", async () => {
    const root = tmp();
    check(await snpa(["reply", root]), 0);
    stop(root, "issue-1");
    draft(root, "issue-1");
    stop(root, "issue-2", { blockers: [blocker, { ...blocker, id: "b2" }] });
    draft(root, "issue-2");
    answer(root, "issue-2");
    stop(root, "issue-3", { kind: "failed" });
    answer(root, "issue-3");
    writeReceipt(join(root, "issue-3"), { replyId: "001", processedAt: now(), stopId: "001", result: "rejected", reason: "why not" });
    stop(root, "issue-4");
    answer(root, "issue-4");
    writeReceipt(join(root, "issue-4"), { replyId: "001", processedAt: now(), stopId: "001", result: "accepted" });
    stop(root, "issue-5", { actions: ["abort"] });
    const out = check(await snpa(["reply", root]), 0);
    for (const word of ["issue-1", "issue-5", "What is the limit?", "a guess", "why not", "--use-draft"]) assert.ok(out.includes(word), `${word}:\n${out}`);

    const projects = projectsRoot();
    writeConfig(projects, "a", valid(root, { runsRoot: root }));
    check(await snpa(["reply", "--all", "--projects-dir", projects]), 0);
  });

  it("回答の書き込みと、却下されるときのエラー", async () => {
    const root = tmp();
    stop(root, "issue-1", { blockers: [blocker, { ...blocker, id: "b2" }] });
    stop(root, "issue-2", { actions: ["abort"] });
    stop(root, "issue-3");
    writeClosed(join(root, "issue-3"), { stopId: "001", closedAt: now(), reason: "restarted" });
    for (const args of [
      ["issue-9", "resume"], ["issue-1", "abort", "--answer", "b1=x"], ["issue-3", "resume"], ["issue-1", "resume", "--use-draft"],
      ["issue-1", "resume", "--answer", "b1"], ["issue-1", "resume", "--answer", "b1=x"], ["issue-1", "resume", "--answer", "b1= ", "--answer", "b9=x"],
      ["issue-2", "resume", "--answer", "b1=x"],
    ]) check(await snpa(["reply", root, ...args]), 1);
    check(await snpa(["reply", root, "issue-1", "resume", "--answer", "b1=x", "--answer", "b2=y"]), 0);
    check(await snpa(["reply", root, "issue-2", "abort"]), 0);
  });
});

describe("watch（英語）", { concurrency: 4 }, () => {
  it("ヘルプと、使い方の誤り", async () => {
    assert.match(check(await snpa(["watch", "--help"]), 0), /usage: snpa watch/);
    const root = tmp();
    for (const args of [[], ["--bogus"], ["--all", root], [root, "--projects-dir", "x"], [join(root, "none")], [root, "--since", "x"]]) {
      check(await snpa(["watch", ...args]), 1);
    }
  });

  it("停止、回答案、回答の結果、解決、完了などの知らせ", async () => {
    const root = tmp();
    stop(root, "issue-1");
    stop(root, "issue-2");
    draft(root, "issue-2");
    stop(root, "issue-3", { kind: "failed" });
    writeClosed(join(root, "issue-3"), { stopId: "001", closedAt: now(), reason: "issue_closed" });
    stop(root, "issue-4");
    writeReply(join(root, "issue-4"), { runId: "issue-4", createdAt: new Date(Date.now() - 600_000).toISOString(), stopId: "001", action: "abort", answers: [], repliedBy: "k" });
    stop(root, "issue-5");
    answer(root, "issue-5");
    writeReceipt(join(root, "issue-5"), { replyId: "001", processedAt: now(), stopId: "001", result: "rejected", reason: "x" });
    answer(root, "issue-5");
    writeReceipt(join(root, "issue-5"), { replyId: "002", processedAt: now(), stopId: "001", result: "accepted" });
    mkdirSync(join(root, "issue-6", "out"), { recursive: true });
    writeFileSync(join(root, "issue-6", "out", "status.json"), "{");

    const p = start(["watch", root, "--since", "2000-01-01T00:00:00Z"]);
    await p.until((o) => /issue-6/.test(o) && /issue-5.*002/.test(o), "知らせ");
    p.child.kill("SIGKILL");
    const r = await p.done;
    assertEnglish(r.all);
    for (let n = 1; n <= 6; n++) assert.ok(r.out.includes(`issue-${n}: `), r.out);
  });

  it("--all の知らせと、runsRoot が無くなったときの知らせ", async () => {
    const projects = projectsRoot();
    const root = tmp();
    const runs = join(root, "runs");
    stop(runs, "issue-1");
    writeConfig(projects, "a", valid(root));
    const p = start(["watch", "--all", "--projects-dir", projects]);
    await p.until((o) => o.includes("a/issue-1: "), "停止の知らせ");
    const { renameSync } = await import("node:fs");
    renameSync(runs, `${runs}.moved`);
    const lines = () => p.output().trim().split("\n").length;
    const before = lines();
    await p.until(() => lines() > before, "runsRoot が無くなった知らせ");
    const gone = lines();
    renameSync(`${runs}.moved`, runs);
    await p.until(() => lines() > gone, "再開の知らせ");
    p.child.kill("SIGKILL");
    assertEnglish((await p.done).all);
  });
});

describe("propose（英語）", { concurrency: 4 }, () => {
  const input = JSON.stringify({ issue: { number: 1, title: "t", body: "b" }, blockers: [blocker], specText: null });
  const fakeClaude = (output: string) => {
    const path = join(tmp(), "claude");
    writeFileSync(path, `#!${process.execPath}\nprocess.stdin.resume(); process.stdin.on("end", () => console.log(${JSON.stringify(output)}));\n`, { mode: 0o755 });
    return path;
  };

  it("使い方と、廃止した copilot", async () => {
    for (const args of [[], ["other"], ["copilot"], ["--help"]]) check(await snpa(["propose", ...args]), 1);
  });

  it("claude の引数の誤り、起動できない、出力の不正", async () => {
    check(await snpa(["propose", "claude", "--bogus"]), 1);
    check(await snpa(["propose", "claude", "--timeout-ms", "0"], { input }), 1);
    check(await snpa(["propose", "claude", "--check", "--claude-bin", "/no/such/claude"]), 1);
    const ok = (structured_output: unknown) => JSON.stringify({ is_error: false, structured_output });
    for (const output of [
      "not json", "{}", JSON.stringify({ is_error: true, result: "bad" }), JSON.stringify({ is_error: true }),
      JSON.stringify({ is_error: true, subtype: "error_max_structured_output_retries" }),
      ok({}), ok({ proposals: {} }), ok({ proposals: { q9: {} } }), ok({ proposals: { q1: { answer: 1 } } }), ok({ proposals: [] }),
    ]) check(await snpa(["propose", "claude", "--claude-bin", fakeClaude(output)], { input }), 1);
  });
});
