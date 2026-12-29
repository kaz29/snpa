import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { launchedByShim, shimNote } from "@snpa/common";
import { parse } from "yaml";
import { z } from "zod";
import { CommandProposer } from "./adapters/command-proposer.js";
import { GitHubTracker } from "./adapters/github.js";
import { diagnose, formatChecks, type Check } from "./check.js";
import { DEFAULT_CONFIG, isDefaultConfigTracked, printable, repositoryRoot } from "./default-config.js";
import { Config } from "./orchestrator/config.js";
import { reportToHerdr, takeHerdrPane } from "./herdr.js";
import { GitOps } from "./orchestrator/git.js";
import { Orchestrator } from "./orchestrator/orchestrator.js";
import type { Logger } from "./orchestrator/ports.js";
import { ProcessRunner } from "./orchestrator/runner.js";
import { RunsRootError, claimOwner, lockRunsRoot } from "./orchestrator/runs-root.js";
import { LegacyStateError } from "./orchestrator/state.js";

const USAGE = `usage: snpa start [--check] [-f <path> | <config>]   (環境変数 GITHUB_TOKEN が必要)
  指定が無ければ、リポジトリの直下の ${DEFAULT_CONFIG} を読む（snpa init で作る）
  -f, --file <path>  読む設定
  --check            起動せずに、設定と GitHub などの前提を点検する。NG があれば 1 で終わる`;

function readArgs(args: string[]) {
  try {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { check: { type: "boolean", default: false }, file: { type: "string", short: "f" } } });
    const paths = [...(values.file === undefined ? [] : [values.file]), ...positionals];
    if (paths.length <= 1) return { check: values.check, configPath: paths[0] };
  } catch (e) {
    console.error((e as Error).message);
  }
  console.error(USAGE);
  process.exit(2);
}

function stopReading(message: string): never {
  console.error(message);
  process.exit(2);
}

/** 指定が無いときに読む設定。Git に追跡されていれば、読まずに止める */
function defaultConfigPath(): string {
  let root: string;
  try {
    root = repositoryRoot(process.cwd());
  } catch (e) {
    stopReading(`既定の設定（${DEFAULT_CONFIG}）を探せません。対象リポジトリの中で snpa init を実行して作るか、-f で設定を指定してください: ${(e as Error).message}`);
  }
  const path = join(root, DEFAULT_CONFIG);
  if (!existsSync(path)) stopReading(`設定がありません: ${path}\nsnpa init で作るか、-f で設定を指定してください`);
  let tracked: boolean;
  try {
    tracked = isDefaultConfigTracked(root);
  } catch (e) {
    stopReading(`設定が Git に追跡されているかを確かめられないので、読みません: ${path}: ${(e as Error).message}`);
  }
  if (tracked) {
    stopReading(
      `設定が Git に追跡されているので、読みません: ${path}\n設定のコマンドは、このマシンで実行されます。中身を確かめたうえで、git rm --cached で追跡から外すか、-f で場所を指定してください`,
    );
  }
  return path;
}

/** 設定は YAML として読む。JSON も読める */
function readConfig(path: string): unknown {
  try {
    return parse(readFileSync(path, "utf8"));
  } catch (e) {
    stopReading(`設定を読めません: ${path}: ${printable((e as Error).message.trim())}`);
  }
}

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * 設定に書くコマンドの先頭の "snpa" を、動いている snpa 自身（node の実体と入口の絶対パス）に置き換える。sandbox.cli は省略できる。
 * PATH を通さないので、Volta などの shim を挟まず、終了の合図が直接届く。形の誤りは、後の検証に任せる。
 */
export function withSelf(raw: unknown, self: string[]): unknown {
  if (!isMap(raw)) return raw;
  const replace = (command: unknown) => (Array.isArray(command) && command[0] === "snpa" ? [...self, ...command.slice(1)] : command);
  const { sandbox = {}, proposer } = raw;
  return {
    ...raw,
    sandbox: isMap(sandbox) ? { ...sandbox, cli: replace(sandbox.cli ?? ["snpa"]) } : sandbox,
    ...(isMap(proposer) ? { proposer: { ...proposer, command: replace(proposer.command) } } : {}),
  };
}

/** 常駐する本体。終了の合図で止まったら、終了コードを返す。呼び出し元はすぐにプロセスを終えること。self は、この snpa を起動するコマンド（snpa コマンドから呼ばれたときだけ） */
export async function start(argv: string[], { self }: { self?: string[] } = {}): Promise<number> {
  const args = readArgs(argv);
  const { check } = args;
  const token = process.env.GITHUB_TOKEN;
  // 点検を含め、この後に起動する子プロセスに HERDR_ を渡さないよう、最初に取り除く
  const herdr = takeHerdrPane(process.env);

  const configPath = args.configPath ?? defaultConfigPath();
  const raw = readConfig(configPath);
  const parsed = Config.safeParse(self ? withSelf(raw, self) : raw);
  if (!parsed.success) {
    console.error(`設定が不正です: ${configPath}\n${z.prettifyError(parsed.error)}`);
    return 2;
  }
  const config = parsed.data;
  // 代わりのコマンドを示せるのは、snpa コマンドから呼ばれたときだけ
  const note = self && launchedByShim() ? shimNote(self[1]!) : undefined;
  if (check) {
    const shim: Check[] = note ? [{ level: "warn", name: "起動のしかた", detail: note }] : [];
    const checks = [...shim, ...(await diagnose({ config, token }))];
    console.log(formatChecks(checks));
    return checks.some((c) => c.level === "ng") ? 1 : 0;
  }
  if (!token) {
    console.error("GITHUB_TOKEN が未設定です");
    return 2;
  }
  if (!config.proposer) {
    console.error("config.proposer が未設定です（ブロッカー解消案を作るコマンド）");
    return 2;
  }

  // 別の snpa start や別のリポジトリの run に触らないよう、recover より前に確かめる
  let release: (() => void) | undefined;
  try {
    release = lockRunsRoot(config.runsRoot);
    claimOwner(config);
    return await serve(config, { token, proposer: config.proposer, note, herdr });
  } catch (e) {
    if (!(e instanceof RunsRootError)) throw e;
    console.error(e.message);
    return 1;
  } finally {
    release?.();
  }
}

/** 常駐して、issue を処理する。runsRoot を占有している間に呼ぶ */
async function serve(
  config: Config,
  { token, proposer, note, herdr }: { token: string; proposer: NonNullable<Config["proposer"]>; note?: string; herdr: ReturnType<typeof takeHerdrPane> },
): Promise<number> {
  const log: Logger = (level, message, meta) =>
    console.log(JSON.stringify({ ts: new Date().toISOString(), level, message, ...meta }));
  if (note) log("warn", note);

  const orchestrator = new Orchestrator({
    config,
    tracker: new GitHubTracker({ owner: config.repo.owner, repo: config.repo.name, token, apiBase: config.repo.apiBase }),
    proposer: new CommandProposer({ command: proposer.command, timeoutMs: proposer.timeoutMs }),
    git: new GitOps(config.git),
    runner: new ProcessRunner({ ...config.sandbox, git: config.git }),
    log,
    onPermissionDenied: () => void stop(1),
  });

  try {
    orchestrator.recover();
  } catch (e) {
    if (!(e instanceof LegacyStateError)) throw e;
    console.error(e.message);
    return 1;
  }

  const releaseHerdr = herdr ? reportToHerdr(herdr, config.runsRoot, log) : undefined;

  let stopping = false;
  let ticking: Promise<void> = Promise.resolve();
  const tick = async () => {
    try {
      await orchestrator.tick();
    } catch (e) {
      log("error", "tick failed", { error: (e as Error).message });
    }
  };
  const loop = async () => {
    while (!stopping) {
      await (ticking = tick());
      await new Promise((r) => setTimeout(r, config.pollIntervalMs));
    }
  };
  let finish = (_code: number) => {};
  const stopped = new Promise<number>((resolve) => (finish = resolve));
  const stop = async (code: number) => {
    if (stopping) return; // sandbox の終了待ち。killGraceMs を過ぎれば SIGKILL されるので、必ず終わる
    stopping = true;
    // 処理中の tick は 3 秒だけ待つ（途中で終わっても、次の起動で続きから処理する）
    await Promise.all([releaseHerdr?.(), orchestrator.shutdown(), Promise.race([ticking, new Promise((r) => setTimeout(r, 3_000))])]);
    finish(code);
  };
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.on(sig, () => {
      if (!stopping) log("info", `received ${sig}; stopping children`);
      void stop(0);
    });
  }
  log("info", "started; waiting for issues", {
    repo: `${config.repo.owner}/${config.repo.name}`,
    label: config.labels.ready,
    runsRoot: config.runsRoot,
  });
  void loop();
  return stopped;
}
