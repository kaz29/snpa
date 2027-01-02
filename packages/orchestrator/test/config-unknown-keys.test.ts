import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { parse } from "yaml";
import { z } from "zod";
import { Config } from "../src/orchestrator/config.js";
import { SNPA, T } from "./helpers.js";
import { fakeGitHub, project, projectsRoot, snpaStart } from "./projects-helpers.js";

/* 設定の知らない項目をエラーにする（docs/specs/issue-239.md） */

const base = () => ({
  repo: { owner: "o", name: "r", cloneUrl: "/r.git" },
  runsRoot: "/runs",
  sandbox: { cli: ["snpa"] },
});

/** 書ける項目。廃止した項目は含めない */
const KEYS = {
  "": [
    "repo", "runsRoot", "runsRetentionDays", "sandbox", "proposer", "auth", "labels", "concurrency", "pollIntervalMs",
    "defaultStack", "maxLoops", "maxRetries", "retryBackoffMs", "maxProposalRounds", "git", "hooks",
  ],
  repo: ["owner", "name", "cloneUrl", "baseBranch", "apiBase"],
  sandbox: ["cli", "cleanIntervalMs", "stallTimeoutMs", "killGraceMs", "monitorIntervalMs"],
  proposer: ["command", "timeoutMs"],
  labels: ["ready", "running", "blocked", "review", "loopExceeded", "failed", "needsHuman"],
  git: ["userName", "userEmail"],
  hooks: ["review"],
};

const SECRET = "ghp_writtenByMistake";

/** 利用者に見せる文。start.ts と projects.ts は、この形で出す */
function errorOf(config: unknown): string {
  const r = Config.safeParse(config);
  assert.ok(!r.success, `エラーになる: ${JSON.stringify(config)}`);
  return z.prettifyError(r.error);
}

const word = (key: string) => new RegExp(`(?<![A-Za-z])${key}(?![A-Za-z])`);

/** base() の section（"" は直下）に、項目を足す */
function withKeys(section: string, keys: Record<string, unknown>): Record<string, unknown> {
  const config: Record<string, any> = { ...base(), proposer: { command: ["true"] }, labels: {}, git: {}, hooks: {} };
  if (section === "") return { ...config, ...keys };
  return { ...config, [section]: { ...config[section], ...keys } };
}

describe("設定の知らない項目", () => {
  const cases: [keyof typeof KEYS, string][] = [
    ["", "concurency"],
    ["repo", "baseBrnach"],
    ["sandbox", "stallTimeoutMS"],
    ["proposer", "timeoutMS"],
    ["labels", "raedy"],
    ["git", "username"],
    ["hooks", "reveiw"],
  ];
  for (const [section, typo] of cases) {
    const location = section ? `${section}.${typo}` : typo;

    it(`${location} はエラーにし、場所と書ける項目の一覧を示して、値は出さない`, () => {
      for (const value of [SECRET, 987654321, { nested: SECRET }, [SECRET], null]) {
        const message = errorOf(withKeys(section, { [typo]: value }));
        assert.ok(message.includes(location), `場所 ${location}:\n${message}`);
        for (const key of KEYS[section]) assert.match(message, word(key), `書ける項目 ${key}:\n${message}`);
        assert.doesNotMatch(message, /writtenByMistake|987654321/);
      }
    });
  }

  it("書ける項目の一覧に、廃止した項目は含めない", () => {
    assert.doesNotMatch(errorOf(withKeys("", { concurency: 1 })), /approvers/);
    assert.doesNotMatch(errorOf(withKeys("sandbox", { stallTimeoutMS: 1 })), /cleanCommand|sandbox\.command/);
  });

  it("複数の書き間違いは、まとめてすべて示す", () => {
    const message = errorOf({
      ...base(),
      concurency: 1,
      maxLoop: 1,
      repo: { ...base().repo, baseBrnach: "develop", apibase: "x" },
      git: { username: "x" },
    });
    for (const location of ["concurency", "maxLoop", "repo.baseBrnach", "repo.apibase", "git.username"]) {
      assert.ok(message.includes(location), `${location}:\n${message}`);
    }
  });

  it("必須の項目の書き間違いは、書き間違えた場所も示す", () => {
    const message = errorOf({ ...base(), repo: { ownr: "o", name: "r", cloneUrl: "/r.git" } });
    assert.ok(message.includes("repo.ownr"), message);
    assert.match(message, word("owner"));
  });

  it("ほかの項目の誤りがあっても、知らない項目を示す", () => {
    const message = errorOf({ ...base(), concurrency: 0, repo: { ...base().repo, baseBrnach: "develop" } });
    assert.match(message, word("concurrency"));
    assert.ok(message.includes("repo.baseBrnach"), message);
  });

  it("知っている項目をすべて書いた設定は通る", () => {
    const r = Config.safeParse({
      repo: { owner: "o", name: "r", cloneUrl: "/r.git", baseBranch: "develop", apiBase: "https://api.github.com" },
      runsRoot: "/runs",
      runsRetentionDays: null,
      sandbox: { cli: ["snpa"], cleanIntervalMs: 1, stallTimeoutMs: 1, killGraceMs: 1, monitorIntervalMs: 1 },
      proposer: { command: ["true"], timeoutMs: 1 },
      auth: { githubTokenEnv: "A" },
      labels: Object.fromEntries(KEYS.labels.map((k) => [k, k])),
      concurrency: 1,
      pollIntervalMs: 1,
      defaultStack: "node",
      maxLoops: 1,
      maxRetries: 0,
      retryBackoffMs: 0,
      maxProposalRounds: 1,
      git: { userName: "n", userEmail: "e" },
      hooks: { review: { command: ["true"], timeoutMs: 1 } },
    });
    assert.ok(r.success, r.success ? "" : z.prettifyError(r.error));
  });

  it("auth の知らない項目は、今までどおり項目名も値も出さない", () => {
    const message = errorOf({ ...base(), auth: { githubTokenEnvv: SECRET } });
    assert.match(message, /auth に書けるのは/);
    assert.doesNotMatch(message, /githubTokenEnvv|writtenByMistake/);
  });

  it("廃止した項目は、今までどおり直し方を案内する", () => {
    assert.match(errorOf({ ...base(), approvers: ["kaz29"] }), /approvers は廃止しました/);
    for (const key of ["command", "cleanCommand"]) {
      const message = errorOf(withKeys("sandbox", { [key]: ["snpa", "run"] }));
      assert.ok(message.includes(`sandbox.${key} は廃止しました`), message);
      assert.match(message, /sandbox\.cli/);
    }
  });

  it("廃止した項目と書き間違いが両方あれば、両方を示す", () => {
    const message = errorOf(withKeys("sandbox", { command: ["snpa"], stallTimeoutMS: 1 }));
    assert.match(message, /sandbox\.command は廃止しました/);
    assert.ok(message.includes("sandbox.stallTimeoutMS"), message);
  });
});

/** 実装前に起動してしまっても、本物の GitHub には向かわない */
const DEAD_API = "http://127.0.0.1:1";

describe("知らない項目のある設定では、snpa start が起動しない", { concurrency: 4 }, () => {
  for (const file of ["config.yaml", "config.json"]) {
    for (const flags of [[], ["--check"]]) {
      it(`${["start", ...flags].join(" ")} は、${file} の書き間違いを示して 2 で終わる`, T, () => {
        const dir = mkdtempSync(join(tmpdir(), "unknown-keys-"));
        const path = join(dir, file);
        const config = {
          repo: { ...base().repo, apiBase: DEAD_API, baseBrnach: SECRET },
          runsRoot: join(dir, "runs"),
          proposer: { command: ["true"] },
        };
        // JSON は YAML としても読める
        writeFileSync(path, JSON.stringify(config));
        const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("HERDR_")));
        const r = spawnSync(process.execPath, [SNPA, "start", ...flags, "-f", path], {
          cwd: dir, env: { ...env, GITHUB_TOKEN: "" }, encoding: "utf8", timeout: 30_000,
        });
        const output = r.stdout + r.stderr;
        assert.equal(r.status, 2, output);
        assert.ok(output.includes("repo.baseBrnach"), output);
        assert.match(output, word("baseBranch"));
        assert.doesNotMatch(output, /writtenByMistake/);
      });
    }
  }

  for (const flags of [[], ["--check"]]) {
    it(`${["start", "--all", ...flags].join(" ")} は、全プロジェクトの書き間違いを示して 2 で終わる`, T, async () => {
      const gh = await fakeGitHub();
      const dir = projectsRoot();
      project(dir, gh, "good");
      project(dir, gh, "typo-root", { file: { concurency: SECRET } });
      project(dir, gh, "typo-repo", { repo: { baseBrnach: SECRET } });
      const p = snpaStart(["--all", ...flags, "--projects-dir", dir], { env: { GITHUB_TOKEN: "" } });
      assert.equal(await p.exitCode(), 2, p.output());
      const output = p.output();
      for (const expected of ["typo-root", "concurency", "typo-repo", "repo.baseBrnach"]) assert.ok(output.includes(expected), `${expected}:\n${output}`);
      assert.doesNotMatch(output, /writtenByMistake/);
      assert.equal(p.started().length, 0, output);
      assert.equal(gh.requests.length, 0, output);
    });
  }
});

describe("文書", () => {
  const root = join(import.meta.dirname, "../../..");
  const read = (path: string) => readFileSync(join(root, path), "utf8");

  it("設定の文書に、知らない項目はエラーになることが書いてある", () => {
    const documented = ["packages/cli/README.md", "docs/orchestrator.md"].some((path) => /知らない項目[^\n]*エラー/.test(read(path)));
    assert.ok(documented, "packages/cli/README.md か docs/orchestrator.md");
  });

  it("文書の設定例（YAML）は、そのまま検証を通る", () => {
    let count = 0;
    for (const path of ["packages/cli/README.md", "docs/orchestrator.md"]) {
      for (const [, block] of read(path).matchAll(/^```yaml\n(.*?)^```$/gms)) {
        const example = parse(block!) as Record<string, unknown>;
        // 設定の例だけを見る（スタックの定義などは除く）
        if (!example.repo && !example.auth) continue;
        count++;
        const merged = { ...base(), ...example, sandbox: { cli: ["snpa"] } };
        const r = Config.safeParse(merged);
        assert.ok(r.success, `${path}:\n${block}\n${r.success ? "" : z.prettifyError(r.error)}`);
      }
    }
    assert.ok(count >= 2, `設定の例が見つからない: ${count}`);
  });

  it("config.example.yaml は、コメントを外した auth の例も検証を通る", () => {
    const content = read("packages/orchestrator/config.example.yaml").replace(/^# (auth:|  [A-Za-z]+Env:)/gm, "$1");
    const example = parse(content) as { auth?: unknown; sandbox: Record<string, unknown> };
    assert.ok(example.auth, "auth の例がある");
    const r = Config.safeParse({ ...example, sandbox: { ...example.sandbox, cli: ["snpa"] } });
    assert.ok(r.success, r.success ? "" : z.prettifyError(r.error));
  });
});
