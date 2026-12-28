import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunRequest, readStatus } from "@snpa/common";
import { cacheVolume, runKey, Sandbox } from "../src/container.js";
import { containerFlow } from "../src/container-flow.js";
import { ensureImage, type ImageRequest } from "../src/image.js";
import { executeRun } from "../src/run.js";
import { Stack } from "../src/stack.js";
import { inspectClone } from "../src/workspace.js";

export const IMAGE = "alpine:3.22";
/** AI が書ける ~/.local/bin を先頭にした PATH。偽のコマンドを置いても CLI が使わないことを確かめる */
export const HOSTILE_PATH = "/home/agent/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
/** 受け取ったものを /work に記録する偽の Claude。n 回目の起動では fake-<n>.sh を実行し、無ければ fake.json の内容を返す */
const FAKE_IMAGE = `snpa-test-claude:${process.pid}`;
const FAKE_DOCKERFILE = `FROM ${IMAGE}
RUN printf '%s\\n' '#!/bin/sh' 'n=$(($(cat /work/fake-n 2>/dev/null || echo 0) + 1)); echo $n > /work/fake-n' 'cat > /work/got-input; cp /work/got-input /work/got-input-$n' 'printf "%s\\0" "$@" > /work/got-args; cp /work/got-args /work/got-args-$n' 'env > /work/got-env; cp /work/got-env /work/got-env-$n' 'ls -A "$CLAUDE_CONFIG_DIR" > /work/got-config' '[ -e /work/fake-hang ] && sleep 300' '[ -e /work/fake-$n.sh ] && exec sh /work/fake-$n.sh' 'cat /work/fake.json' 'exit "$(cat /work/fake-code)"' > /usr/local/bin/claude && chmod 755 /usr/local/bin/claude
`;
// 本物の認証情報をテストのコンテナに渡さない
delete process.env.ANTHROPIC_API_KEY;
process.env.CLAUDE_CODE_OAUTH_TOKEN = "dummy-token-for-test";
process.env.GITHUB_TOKEN = "dummy-github-token-for-test";
for (const who of ["AUTHOR", "COMMITTER"]) Object.assign(process.env, { [`GIT_${who}_NAME`]: "t", [`GIT_${who}_EMAIL`]: "t@t" });
export const sh = (cmd: string, args: string[], cwd?: string) => execFileSync(cmd, args, { cwd, encoding: "utf8" }).trim();
/** 指示書はコミット済みで、偽の Claude が使うファイルは無視される状態にする */
export function commitAll(workdir: string) {
  writeFileSync(join(workdir, ".git/info/exclude"), "/got-*\n/fake*\n/setup-env\n/started\n");
  sh("git", ["add", "."], workdir);
  sh("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "spec"], workdir);
}
export const tmp = () => mkdtempSync(join(tmpdir(), "container-"));

export function clone(origin?: string) {
  const root = tmp();
  const workdir = join(root, "work");
  sh("git", ["init", "-q", "-b", "ai/issue-1", workdir]);
  sh("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init"], workdir);
  if (origin) sh("git", ["remote", "add", "origin", origin], workdir);
  mkdirSync(join(root, "out"));
  const req = RunRequest.parse({
    schemaVersion: 1, runId: "issue-1", issue: { id: "1", title: "t" }, specPath: "spec.md", stack: "s", maxLoops: 3,
    outputDir: join(root, "out"), workdir, git: { branch: "ai/issue-1", baseSha: sh("git", ["rev-parse", "HEAD"], workdir) },
    github: { owner: "o", repo: "r", apiBase: "http://127.0.0.1:1" }, // つながらない
  });
  return { root, workdir, req };
}
export const failsWith = (code: string) => (e: unknown) => (e as { code?: string }).code === code;

const hasDocker = spawnSync("docker", ["version"], { stdio: "ignore" }).status === 0;
// CI で気づかないうちに省かれないよう、CI では Docker が無ければ失敗させる。
// snpa のコンテナの中のように、CI が設定されていて Docker を使えない場所では、SNPA_TEST_NO_DOCKER=1 で省く
export const noDocker = process.env.SNPA_TEST_NO_DOCKER === "1" ? "SNPA_TEST_NO_DOCKER=1 です" : !hasDocker && !process.env.CI ? "Docker がありません" : false;

/** 後で消す run を登録する */
export function track(outputDir: string, workdir: string): string {
  const key = runKey(outputDir);
  keys.push(key);
  caches.push(cacheVolume(inspectClone(workdir), "s"));
  return key;
}
export function buildFakeClaude(): string {
  execFileSync("docker", ["build", "-q", "-t", FAKE_IMAGE, "-"], { input: FAKE_DOCKERFILE });
  return FAKE_IMAGE;
}

const keys: string[] = [];
export const caches: string[] = [];
export const ids = (key: string, what: "ps" | "volume" | "network") =>
  sh("docker", what === "ps" ? ["ps", "-aq", "--filter", `label=snpa.run=${key}`] : [what, "ls", "-q", "--filter", `label=snpa.run=${key}`]).split("\n").filter(Boolean);

/** テストで作ったコンテナ、volume、イメージを消す */
export function cleanUp() {
  for (const key of keys) {
    const c = ids(key, "ps");
    if (c.length) sh("docker", ["rm", "-f", "-v", ...c]);
    const n = ids(key, "network");
    if (n.length) sh("docker", ["network", "rm", ...n]);
    const v = ids(key, "volume");
    if (v.length) sh("docker", ["volume", "rm", ...v]);
  }
  for (const c of caches) spawnSync("docker", ["volume", "rm", c], { stdio: "ignore" });
  spawnSync("docker", ["rmi", FAKE_IMAGE], { stdio: "ignore" });
}

export function prepare(over: Record<string, unknown> = {}) {
  const c = clone();
  const key = track(c.req.outputDir, c.workdir);
  writeFileSync(join(c.workdir, "lock"), "1");
  const def = { image: IMAGE, test: "true", setup: ["echo run >> /cache/setups"], lockfiles: ["lock"], depDirs: ["node_modules"], ...over };
  const logs: string[] = [];
  const warnings: string[] = [];
  // Claude CLI の追加は時間がかかるので、元のイメージのまま使う
  const prepareImage = async (r: ImageRequest) => (await ensureImage(r.base, r), r.base);
  const start = (signal = new AbortController().signal, serviceTimeoutMs?: number) =>
    Sandbox.start({ serviceTimeoutMs, req: c.req, stack: Stack.parse(def), auth: "CLAUDE_CODE_OAUTH_TOKEN", signal, onLine: () => {}, log: (m) => logs.push(m), warn: (m) => warnings.push(m), prepareImage });
  const stacksDir = join(c.root, "stacks");
  mkdirSync(join(stacksDir, "s"), { recursive: true });
  writeFileSync(join(stacksDir, "s", "stack.yaml"), JSON.stringify(def)); // JSON は YAML としても読める
  const flow = containerFlow({ stacksDir, onLine: () => {}, prepareImage });
  return { ...c, key, logs, warnings, start, flow };
}

/** 本物の Redis と、作業用コンテナから命令を送るシェルの書き方（alpine には redis-cli が無い） */
export const REDIS = { image: "redis:7-alpine", ready: "redis-cli ping" };
export const redis = (command: string, host = "redis") => `printf '${command}\\r\\nQUIT\\r\\n' | nc -w 3 ${host} 6379`;
/** コンテナに付いている匿名 volume */
export const anonymousVolumes = (container: string) =>
  sh("docker", ["inspect", "--format", '{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}} {{end}}{{end}}', container]).split(" ").filter(Boolean);
export const volumeExists = (name: string) => spawnSync("docker", ["volume", "inspect", name], { stdio: "ignore" }).status === 0;

/** 偽の Claude で run 全体を実行する */
export function prepareAnalysis(result: unknown, { code = 0, stack = {}, timeoutMs = 60_000, commandTimeoutMs = 60_000 }: { code?: number; stack?: Record<string, unknown>; timeoutMs?: number; commandTimeoutMs?: number } = {}) {
  const p = prepare(stack);
  buildFakeClaude();
  writeFileSync(join(p.workdir, "spec.md"), "上限を付ける");
  commitAll(p.workdir);
  writeFileSync(join(p.workdir, "fake.json"), typeof result === "string" ? result : JSON.stringify(result));
  writeFileSync(join(p.workdir, "fake-code"), String(code));
  const flow = containerFlow({ stacksDir: join(p.root, "stacks"), onLine: () => {}, prepareImage: async () => FAKE_IMAGE, claudeTimeoutMs: timeoutMs, commandTimeoutMs, pushRetryMs: [0] });
  return {
    ...p,
    run: (signal?: AbortSignal, over: Partial<RunRequest> = {}) => executeRun({ ...p.req, ...over }, { flow, signal }),
    status: () => readStatus(p.req.outputDir)!,
    got: (name: string) => readFileSync(join(p.workdir, `got-${name}`), "utf8"),
    events: () => readFileSync(join(p.req.outputDir, "events.jsonl"), "utf8"),
  };
}
export const ok = (blockers: unknown) => ({ is_error: false, subtype: "success", structured_output: { blockers }, num_turns: 3, total_cost_usd: 0.01, modelUsage: { "claude-x": {} } });
export const blocker = { id: "max", kind: "spec_ambiguity", question: "上限は?", evidence: "spec.md", impact: "作り直し", options: [{ label: "10", description: "十件" }] };
