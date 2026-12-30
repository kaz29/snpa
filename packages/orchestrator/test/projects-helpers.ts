import { spawn, type ChildProcess } from "node:child_process";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after } from "node:test";
import { fileURLToPath } from "node:url";
import { TrackerPermissionError } from "../src/orchestrator/ports.js";
import { setup, sleep, type Setup } from "./helpers.js";

/* `snpa start --all` のテストの共通処理。GitHub は偽物で、リポジトリごとに FakeTracker を持つ */

const here = dirname(fileURLToPath(import.meta.url));
/** 起動するもの。SNPA_CLI に snpa の入口の絶対パスを指定すると、`snpa start` で動かす */
const START = process.env.SNPA_CLI ? [process.env.SNPA_CLI, "start"] : ["--import", import.meta.resolve("tsx"), resolve(here, "../src/main.ts")];
export const TOKEN = "dummy-token-206";

export async function until(cond: () => boolean, what: () => string, ms = 30_000) {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timeout: ${what()}`);
    await sleep(30);
  }
}

const children: ChildProcess[] = [];
after(() => children.forEach((c) => c.kill("SIGKILL")));

interface Reply {
  status: number;
  headers?: Record<string, string>;
}

/** 偽の GitHub の REST API。/repos/o/<名前> ごとに、add で足したプロジェクトの FakeTracker を見せる */
export async function fakeGitHub() {
  const repos = new Map<string, Setup>();
  const requests: { repo: string; method: string; auth?: string }[] = [];
  /** GraphQL の要求。requests の件数には含めない */
  const graphql: { repo: string; auth?: string }[] = [];
  const fake = {
    apiBase: "",
    requests,
    graphql,
    count: (repo: string) => requests.filter((r) => r.repo === repo).length,
    /** null でなければ、この応答を返す */
    respond: null as ((repo: string) => Reply | null) | null,
    repos,
  };
  const server = createServer(async (req, res: ServerResponse) => {
    let text = "";
    for await (const c of req) text += c;
    const url = new URL(req.url!, "http://x");
    const [, repo, id, sub, name] = /^\/repos\/o\/([^/]+)\/issues(?:\/(\d+))?(?:\/(\w+))?(?:\/(.+))?$/.exec(url.pathname) ?? [];
    // PR の Draft を外すときの GraphQL。外す必要の無い PR を返す
    if (url.pathname === "/graphql") {
      graphql.push({ repo: (JSON.parse(text) as { variables?: { repo?: string } }).variables?.repo ?? "", auth: req.headers.authorization });
      return res.end(JSON.stringify({ data: { repository: { pullRequest: { id: "PR", isDraft: false, state: "OPEN" } } } }));
    }
    const send = (b: unknown) => res.setHeader("Content-Type", "application/json").end(JSON.stringify(b));
    // --check だけが使う要求（ラベル、ブランチ、PR の一覧）
    const [, checked, kind] = /^\/repos\/o\/([^/]+)\/(labels|pulls|git)(?:\/|$)/.exec(url.pathname) ?? [];
    if (checked && repos.has(checked)) {
      requests.push({ repo: checked, method: req.method!, auth: req.headers.authorization });
      const failed = fake.respond?.(checked);
      if (failed) return res.writeHead(failed.status, failed.headers).end(JSON.stringify({ message: "failed" }));
      return send(kind === "labels" ? Object.values(repos.get(checked)!.config.labels).map((name) => ({ name })) : []);
    }
    const s = repos.get(repo ?? "");
    if (!s) return res.writeHead(404).end("{}");
    requests.push({ repo: repo!, method: req.method!, auth: req.headers.authorization });
    const other = fake.respond?.(repo!);
    if (other) return res.writeHead(other.status, other.headers).end(JSON.stringify({ message: "failed" }));
    const gh = (i: { number: number; title: string; body: string; url: string; state: string; labels: string[] }) => ({ ...i, html_url: i.url });
    try {
      if (!id) return send((await s.tracker.listByLabel(url.searchParams.get("labels")!)).map(gh));
      if (!sub) return send(gh(await s.tracker.getIssue(id)));
      if (sub === "events") return send([]);
      if (sub === "comments") return send({ id: 1, body: "", user: null, html_url: "http://x" });
      await s.tracker.setLabels(id, req.method === "DELETE" ? { remove: [decodeURIComponent(name!)] } : { add: JSON.parse(text).labels });
      send([]);
    } catch (e) {
      res.writeHead(e instanceof TrackerPermissionError ? 403 : 500).end(JSON.stringify({ message: (e as Error).message }));
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  after(() => {
    server.closeAllConnections();
    server.close();
  });
  fake.apiBase = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return fake;
}
export type GitHub = Awaited<ReturnType<typeof fakeGitHub>>;

/** プロジェクトの置き場 */
export const projectsRoot = () => join(mkdtempSync(join(tmpdir(), "projects-")), "projects");

export function writeConfig(dir: string, name: string, config: unknown): void {
  mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(join(dir, name, "config.yaml"), JSON.stringify(config)); // JSON は YAML として読める
}

export interface ProjectOptions {
  /** setup() の設定の上書き */
  config?: Record<string, unknown>;
  /** config.yaml の上書き */
  file?: Record<string, unknown>;
  /** config.yaml の repo の上書き */
  repo?: Record<string, unknown>;
}

/**
 * <dir>/<name>/config.yaml を作る。runsRoot は省略する。
 * 戻り値の s は helpers の関数（dirOf や stateOf）にそのまま渡せる。
 */
export function project(dir: string, gh: GitHub, name: string, { config = {}, file = {}, repo = {} }: ProjectOptions = {}) {
  const s = setup(config);
  s.config.runsRoot = join(dir, name, "runs");
  s.config.repo.name = name;
  s.config.repo.apiBase = gh.apiBase;
  Object.assign(s.config.repo, repo);
  gh.repos.set(s.config.repo.name, s);
  const { runsRoot: _, ...rest } = s.config;
  const yaml = { ...rest, proposer: { command: ["true"] }, pollIntervalMs: 100, sandbox: { ...s.config.sandbox, killGraceMs: 8_000 }, ...file };
  writeConfig(dir, name, yaml);
  return { s, yaml };
}

export interface RunOptions {
  env?: Record<string, string | undefined>;
  cwd?: string;
}

/** `snpa start <args>` を起動する */
export function snpaStart(args: string[], { env = {}, cwd = tmpdir() }: RunOptions = {}) {
  // このテストを herdr の中で動かしても、本物には伝えない
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("HERDR_")));
  const full: NodeJS.ProcessEnv = { ...base, GITHUB_TOKEN: TOKEN, ...env };
  for (const [k, v] of Object.entries(full)) if (v === undefined) delete full[k];
  const child = spawn(process.execPath, [...START, ...args], { cwd, env: full, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  let stdout = "";
  let stderr = "";
  child.stdout!.on("data", (b) => (stdout += b));
  child.stderr!.on("data", (b) => (stderr += b));
  let code: number | null | undefined;
  child.on("close", (c) => (code = c));
  const output = () => stdout + stderr;
  const logs = () =>
    stdout.split("\n").slice(0, -1).filter((l) => l.startsWith("{")).map((l) => JSON.parse(l) as Record<string, unknown>);
  const exitCode = async () => {
    await until(() => code !== undefined, () => `snpa start が終わらない:\n${output().slice(-2_000)}`).catch((e) => {
      child.kill("SIGKILL");
      throw e;
    });
    return code;
  };
  return {
    child,
    output,
    logs,
    started: () => logs().filter((l) => l.message === "started; waiting for issues"),
    exitCode,
    /** 条件が満たされるまで待つ。先に終わってしまったら失敗 */
    wait: async (cond: () => boolean, what = "条件") => {
      await until(() => cond() || code !== undefined, () => `${what}を満たさない:\n${output().slice(-3_000)}`);
      assert.equal(code, undefined, `常駐せずに終わった:\n${output()}`);
    },
    stop: async (signal: NodeJS.Signals = "SIGTERM") => {
      child.kill(signal);
      assert.equal(await exitCode(), 0, output());
    },
  };
}
