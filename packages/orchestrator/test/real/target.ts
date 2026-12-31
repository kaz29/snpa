import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEventsJsonl, readStatus, type Status } from "@snpa/common";
import { startFakeGitHub } from "../../../sandbox/test/fake-github.js";
import { setup, sleep, type Setup } from "../helpers.js";
import type { E2eTarget } from "../targets.js";

/* 本物の snpa と Docker で e2e を動かす。偽物は Claude と GitHub API だけ（docs/contract-test.md） */

const here = dirname(fileURLToPath(import.meta.url));
/** SNPA_CLI で、別の入口（packages/cli や配布物）に替えられる。絶対パスで指定する */
const SNPA = process.env.SNPA_CLI ?? resolve(here, "../../../sandbox/bin/snpa.mjs");
/** スタック名はイメージと共通キャッシュの名前に入る。このテストが作ったものだけを消せるよう、プロセスごとに変える */
const STACK = `snpa-e2e-${process.pid}`;
const IMAGE = `${STACK}:base`;

export const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const lines = (text: string) => text.split("\n").filter(Boolean);
/** その run のコンテナ、ネットワーク、専用 volume */
export const resourcesOf = (outputDir: string) => {
  const filter = ["--filter", `label=snpa.output-dir=${outputDir}`];
  return {
    containers: lines(docker("ps", "-aq", ...filter)),
    networks: lines(docker("network", "ls", "-q", ...filter)),
    volumes: lines(docker("volume", "ls", "-q", ...filter)),
  };
};
/** その run のコンテナを消し、無くなるまで待つ。snpa や Docker が消している途中だと rm は失敗する */
async function removeContainers(out: string): Promise<void> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const { containers } = resourcesOf(out);
    if (!containers.length) return;
    try {
      docker("rm", "-f", ...containers);
    } catch (e) {
      if (!/is already in progress/.test((e as Error).message)) throw e;
    }
    assert.ok(Date.now() < deadline, `コンテナが消えません: ${containers.join(" ")}`);
    await sleep(200);
  }
}
export const caches = () => lines(docker("volume", "ls", "-q", "--filter", `name=snpa-cache-${STACK}-`));

const outDirs = (s: Setup) => {
  const root = s.config.runsRoot;
  return existsSync(root) ? readdirSync(root).map((runId) => ({ runId, out: join(root, runId, "out") })).filter((r) => existsSync(r.out)) : [];
};
const pidOf = (out: string) => {
  try {
    return Number(readFileSync(join(out, "sandbox.pid"), "utf8")) || null;
  } catch {
    return null;
  }
};
function kill(pid: number, signal: NodeJS.Signals) {
  try {
    process.kill(pid, signal);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e;
  }
}

/** CLI 自体が落ちる・固まる場面。attempt 回目の起動で、when を満たしたらシグナルを送る */
const FAULTS: Record<string, { attempt: number; signal: NodeJS.Signals; when: (s: Status) => boolean }[]> = {
  crash: [{ attempt: 1, signal: "SIGKILL", when: (s) => s.phase === "spec_analysis" }],
  loop_crash: [
    { attempt: 1, signal: "SIGKILL", when: (s) => s.loop.current === 3 },
    { attempt: 2, signal: "SIGKILL", when: () => true },
  ],
  stall: [{ attempt: 1, signal: "SIGSTOP", when: (s) => s.phase === "spec_analysis" }],
};
function injectFaults(s: Setup): () => void {
  const done = new Set<unknown>();
  const timer = setInterval(() => {
    for (const { runId, out } of outDirs(s)) {
      const title = s.tracker.issues.get(runId.replace("issue-", ""))?.title ?? "";
      const faults = FAULTS[/\[(\w+)\]/.exec(title)?.[1] ?? ""];
      const status = faults && readStatus(out);
      const pid = pidOf(out);
      if (!status || status.state !== "running" || !pid || !existsSync(join(out, "events.jsonl"))) continue;
      const attempt = parseEventsJsonl(readFileSync(join(out, "events.jsonl"), "utf8")).events.filter((e) => e.type === "run_started").length;
      const fault = faults.find((f) => f.attempt === attempt && !done.has(f) && f.when(status));
      if (!fault) continue;
      done.add(fault);
      kill(pid, fault.signal);
    }
  }, 20);
  return () => clearInterval(timer);
}

export async function startRealTarget(): Promise<{ target: E2eTarget; close: () => Promise<void> }> {
  // 本物の認証情報を使わない
  const secrets = { CLAUDE_CODE_OAUTH_TOKEN: "dummy-claude-token-for-e2e", GITHUB_TOKEN: "dummy-github-token-for-e2e" };
  for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]) delete process.env[name];
  Object.assign(process.env, secrets);

  const github = await startFakeGitHub();
  docker("build", "-q", "-t", IMAGE, join(here, "fake-claude"));
  const stacksDir = mkdtempSync(join(tmpdir(), "stacks-"));
  mkdirSync(join(stacksDir, STACK));
  writeFileSync(join(stacksDir, STACK, "stack.yaml"), JSON.stringify({ image: IMAGE, test: "true", depDirs: ["node_modules"] })); // JSON は YAML としても読める

  let repos = 0;
  const stops = new Map<Setup, () => void>();
  const target: E2eTarget = {
    name: "実CLI",
    readsSpec: true,
    stallTimeoutMs: 6_000,
    timeoutMs: 180_000,
    concurrency: 4,
    secrets: Object.values(secrets),
    setup: (over = {}, opts = {}) => {
      const s = setup(
        { defaultStack: STACK, ...over, sandbox: { cli: [process.execPath, SNPA, "--stacks-dir", stacksDir], killGraceMs: 10_000, ...over.sandbox } },
        { ...opts, repo: { ...opts.repo, name: `r${++repos}`, apiBase: github.apiBase } },
      );
      assert.match(s.config.repo.apiBase, /^http:\/\/127\.0\.0\.1:/); // 本物の GitHub につながない
      stops.set(s, injectFaults(s));
      return s;
    },
    teardown: async (s) => {
      stops.get(s)?.();
      s.orch.shutdown();
      for (const { out } of outDirs(s)) {
        const pid = pidOf(out); // 失敗したテストで残ったもの。終わっていればファイルは無い
        if (pid) kill(pid, "SIGKILL");
        // snpa clean は、強制終了の直後は「実行中」とみなして消さないので、使わない
        await removeContainers(out);
        const { networks, volumes } = resourcesOf(out);
        if (networks.length) docker("network", "rm", ...networks);
        if (volumes.length) docker("volume", "rm", ...volumes);
      }
    },
  };
  const close = async () => {
    await github.close();
    const volumes = caches();
    if (volumes.length) docker("volume", "rm", ...volumes);
    const images = lines(docker("images", "--format", "{{.Repository}}:{{.Tag}}", "--filter", `reference=snpa/${STACK}`));
    docker("rmi", ...images, IMAGE);
  };
  return { target, close };
}
