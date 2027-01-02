import { createHash } from "node:crypto";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { forgetSetup, SETUP_HASH_FILE, t, type RunRequest } from "@snpa/common";
import type { AuthEnv } from "./auth.js";
import { COMPOSER_AUTH_DIR, COMPOSER_AUTH_FILE, composerAuthHint, composerCredentials, withComposerAuth } from "./composer-auth.js";
import { docker, dockerOk, isSupportedDocker, MIN_DOCKER, seconds, type DockerResult } from "./docker.js";
import { EGRESS_DEFAULTS, egressEnv, startEgress } from "./egress.js";
import { RunFailure } from "./flow.js";
import { prepareClaudeImage, type PrepareImage } from "./image.js";
import { limitArgs, limitMessages, readLimitHits } from "./limits.js";
import { startProxy } from "./proxy.js";
import { allowedHosts, preloadScript, REGISTRY_DIR, REGISTRY_PRELOAD, registryAuthHint, registryTokens, type RegistryToken } from "./registries.js";
import { Services } from "./services.js";
import type { Stack } from "./stack.js";
import { createMountPoints, expandDepDirs, inspectClone, setupHash } from "./workspace.js";

const WORK = "/work";
const HOME = "/home/agent";
const CACHE = "/cache";
const LABEL = "snpa";
/** run のコンテナと専用 volume に付けるラベル。値は runKey */
export const RUN_LABEL = `${LABEL}.run`;
/** 絶対パスで起動する。名前だけだと PATH で探され、AI が HOME に置いた偽物が動いて、テストの合否や再起動を偽れる（docs/container.md「CLI が起動するコマンド」） */
export const SHELL = "/bin/sh";
const SLEEP = "/bin/sleep";
/** setup やテストなど、1 回のコマンドの上限 */
export const COMMAND_TIMEOUT_MS = 30 * 60_000;
/** 作業用コンテナのネットワーク。外に出られず、ホスト側のアドレスも持たない */
const ISOLATED = ["--internal", ...["ipv4", "ipv6"].flatMap((v) => ["-o", `com.docker.network.bridge.gateway_mode_${v}=isolated`])];
/** 1 回のコマンドと、1 回の run で知らせる、断った宛先の数の上限。宛先は AI が決められる */
const MAX_DENIED = 20;

const short = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 12);

/** run の識別子。runId はリポジトリが違うと重なるので、出力先の絶対パスから作る。 */
export const runKey = (outputDir: string) => short(realpathSync(outputDir));
/** 共通キャッシュの volume 名。リポジトリとスタックの組ごとに 1 つ（D17） */
export const cacheVolume = (repo: string, stack: string) => `snpa-cache-${stack.slice(0, 40)}-${short(JSON.stringify([repo, stack]))}`;

/** run のコンテナとネットワークをすべて消す。中のプロセスも止まる。サービスのデータ（匿名 volume）も消える。 */
export async function removeRunContainers(key: string): Promise<void> {
  const ids = await dockerOk(t("コンテナの確認", "Listing containers"), ["ps", "-aq", "--filter", `label=${RUN_LABEL}=${key}`]);
  if (ids) await dockerOk(t("コンテナの削除", "Removing containers"), ["rm", "-f", "-v", ...ids.split("\n")]);
  const networks = await dockerOk(t("ネットワークの確認", "Listing networks"), ["network", "ls", "-q", "--filter", `label=${RUN_LABEL}=${key}`]);
  if (networks) await dockerOk(t("ネットワークの削除", "Removing networks"), ["network", "rm", ...networks.split("\n")]);
}

interface Volume {
  name: string;
  target: string;
  kind: "deps" | "home" | "cache";
}

/** --mount の値。パスのカンマや引用符で項目を足されないよう、CSV として書く */
export function mountArg(fields: Record<string, string | true>): string {
  return Object.entries(fields)
    .map(([k, v]) => (v === true ? k : `${k}=${v}`))
    .map((f) => (/[",\r\n]/.test(f) ? `"${f.replaceAll('"', '""')}"` : f))
    .join(",");
}

export interface SandboxOptions {
  req: RunRequest;
  stack: Stack;
  /** Claude の認証に使う環境変数。値は中継用コンテナにだけ渡す（D25） */
  auth: AuthEnv;
  signal: AbortSignal;
  /** コンテナや docker の出力 */
  onLine: (line: string) => void;
  /** 進み具合 */
  log: (message: string) => void;
  /** 人に気づいてほしいこと */
  warn: (message: string) => void;
  prepareImage?: PrepareImage;
  /** サービスが使えるようになるまで待つ時間 */
  serviceTimeoutMs?: number;
  /** 起動時の setup の、コマンド 1 つの上限。省略時は 30 分 */
  commandTimeoutMs?: number;
}

export interface ExecOptions {
  /** このコマンドにだけ渡す環境変数。ホストのプロセス一覧から見え、コンテナ内の AI も読めるので、秘密情報を入れない */
  env?: Record<string, string>;
  /** これを過ぎたら timedOut で返す。中のプロセスは restart するまで残る */
  timeoutMs?: number;
  /** tail に残す行数 */
  tailLines?: number;
}
export type ExecResult = Pick<DockerResult, "code" | "timedOut" | "tail">;
export interface ExecFileOptions {
  env?: Record<string, string>;
  /** 標準入力に渡す内容 */
  input: string;
  /** 省略時は run の中断だけで止まる。止まるのは docker コマンドで、中のプロセスは remove するまで残る */
  signal?: AbortSignal;
}

const envArgs = (env: Record<string, string> = {}) => Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]);

/** 1 回の run で使うコンテナ。start したら、必ず remove する。 */
export class Sandbox {
  private stopProxy?: () => void;
  private stopEgress?: () => void;
  /** 中継か出口が落ちたら、理由（RunFailure）を付けて中断する。落ちたままだと、Claude やテストが長く待った末に、別の失敗に見える */
  private readonly down = new AbortController();
  /** 今までに断った宛先と、実行中のコマンドの間に断った宛先 */
  private readonly denied = new Set<string>();
  private readonly recentlyDenied = new Set<string>();

  private constructor(
    private readonly opts: SandboxOptions,
    private readonly key: string,
    readonly name: string,
    private readonly network: string,
  ) {
    const { stack, signal, onLine, log, serviceTimeoutMs } = opts;
    this.services = new Services({ services: stack.services, key, network, labels: this.labels("service"), signal, onLine, log, readyTimeoutMs: serviceTimeoutMs });
  }

  private image = "";
  private tokens: RegistryToken[] = [];
  /** COMPOSER_AUTH の中身。composerAuth が無ければ null */
  private composerAuth: string | null = null;
  private readonly services: Services;
  /** 専用 volume を重ねたディレクトリ（clone からの相対パス） */
  depDirs: string[] = [];

  static async start(opts: SandboxOptions): Promise<Sandbox> {
    const { req, stack, signal } = opts;
    const uid = process.getuid?.() ?? 0;
    const gid = process.getgid?.() ?? 0;
    if (uid === 0) throw new RunFailure("ROOT_USER", t("root では実行できません（Claude CLI が root での自動実行を拒否します）", "Cannot run as root (Claude CLI refuses to run automatically as root)"), false);
    const repo = inspectClone(req.workdir);
    const version = await dockerOk(t("Docker への接続", "Connecting to Docker"), ["version", "--format", "{{.Server.Version}}"], { signal });
    // 古い版は設定を無視し、ホストに届くまま動くことがある
    if (!isSupportedDocker(version)) throw new RunFailure("DOCKER_UNSUPPORTED", t(`Docker ${version} では外への通信を制限できません。${MIN_DOCKER} 以上にしてください`, `Docker ${version} cannot restrict outbound traffic. Use ${MIN_DOCKER} or later`), false);

    const tokens = registryTokens(stack);
    const composerAuth = composerCredentials(stack).json;
    const key = runKey(req.outputDir);
    const sandbox = new Sandbox(opts, key, `snpa-${req.runId.slice(0, 40)}-${key}`, `snpa-net-${key}`);
    sandbox.tokens = tokens;
    sandbox.composerAuth = composerAuth;
    await sandbox.remove(); // CLI が強制終了されると残る

    const image = await (opts.prepareImage ?? prepareClaudeImage)({ base: stack.image, stack: req.stack, uid, gid, signal, onLine: opts.onLine });
    await sandbox.services.pull();
    const depDirs = expandDepDirs(req.workdir, stack.depDirs);
    createMountPoints(req.workdir, depDirs);
    sandbox.image = image;
    sandbox.depDirs = depDirs;
    const deps = depDirs.map((d): Volume => ({ name: `snpa-deps-${key}-${short(d)}`, target: `${WORK}/${d}`, kind: "deps" }));
    const volumes: Volume[] = [
      ...deps,
      { name: `snpa-home-${key}`, target: HOME, kind: "home" },
      { name: cacheVolume(repo, req.stack), target: CACHE, kind: "cache" },
    ];
    await sandbox.ensureVolumes(volumes, image, uid, gid);

    const mounts: Record<string, string | true>[] = [
      { type: "bind", source: realpathSync(req.workdir), target: WORK },
      // 書き込めると、hooks や config に仕込んだコマンドが、ホスト側の git で実行される（D21）
      { type: "bind", source: realpathSync(join(req.workdir, ".git")), target: `${WORK}/.git`, readonly: true },
      ...volumes.map((v) => ({ type: "volume", source: v.name, target: v.target })),
      // 認証情報は、コンテナと一緒に消える場所に置く
      ...[tokens.length ? REGISTRY_DIR : null, composerAuth ? COMPOSER_AUTH_DIR : null]
        .filter((target) => target !== null)
        .map((target) => ({ type: "tmpfs", target, "tmpfs-mode": "1777" })),
    ];
    const env: Record<string, string> = { ...EGRESS_DEFAULTS, ...stack.env, ...egressEnv(Object.keys(stack.services)), HOME, DISABLE_AUTOUPDATER: "1" };
    if (tokens.length) env.NODE_OPTIONS = [stack.env.NODE_OPTIONS, `--require=${REGISTRY_PRELOAD}`].filter(Boolean).join(" ");
    const { network } = sandbox;
    const helper = { network, signal, onLine: opts.onLine, onDown: (e: RunFailure) => sandbox.down.abort(e) };
    try {
      signal.throwIfAborted();
      await dockerOk(t("ネットワークの作成", "Creating the network"), ["network", "create", ...ISOLATED, ...sandbox.labels("network"), network]);
      // 同時に起動して待ち時間を減らす。1 つが失敗しても、後から残りができないよう、すべて終わるのを待ってから片付ける
      const started = await Promise.allSettled([
        startEgress({
          ...helper, name: `snpa-egress-${key}`, labels: sandbox.labels("egress"), allowHosts: allowedHosts(stack), onDenied: (t) => sandbox.onDenied(t),
        }).then((stop) => (sandbox.stopEgress = stop)),
        startProxy({ ...helper, auth: opts.auth, name: `snpa-proxy-${key}`, labels: sandbox.labels("proxy") }).then((stop) => (sandbox.stopProxy = stop)),
        // 途中で docker コマンドだけを止めると、後からコンテナができて残るので、signal は渡さない
        dockerOk(t("コンテナの起動", "Starting the container"), [
          "run", "-d", "--init", "--name", sandbox.name, "--network", network, ...sandbox.labels("container"),
          "--user", `${uid}:${gid}`, "--workdir", WORK, "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
          ...limitArgs(stack.limits),
          ...mounts.flatMap((m) => ["--mount", mountArg(m)]),
          ...envArgs(env),
          "--entrypoint", SLEEP, image, "infinity",
        ]),
      ]);
      signal.throwIfAborted();
      for (const r of started) if (r.status === "rejected") throw r.reason;
      await sandbox.writeCredentials();
      // 上限が無いと、止まったままの setup を誰も打ち切らない。heartbeat は進むので、無応答としても検知されない
      const timeoutMs = opts.commandTimeoutMs ?? COMMAND_TIMEOUT_MS;
      const failed = await sandbox.setup({ timeoutMs });
      if (failed) {
        const names = Object.keys(stack.services);
        const hint = names.length
          ? t(`\nサービス（${names.join("、")}）は setup の後に起動します。テーブルの作成などは test に含めてください`, `\nServices (${names.join(", ")}) start after setup. Put table creation and the like in test`)
          : "";
        const why = failed.timedOut
          ? t(`setup が ${seconds(timeoutMs)} 秒以内に終わりませんでした`, `setup did not finish within ${seconds(timeoutMs)} seconds`)
          : t(`setup に失敗しました（終了コード ${failed.code}）`, `setup failed (exit code ${failed.code})`);
        throw new RunFailure("SETUP_FAILED", `${why}: ${failed.command}\n${failed.tail}${hint}`, true);
      }
      await sandbox.services.start();
    } catch (e) {
      await sandbox.remove().catch((err: Error) => opts.log(err.message)); // 元の失敗を隠さない
      throw e;
    }
    return sandbox;
  }

  /** シェルのコマンドを実行し、終了コードと出力の末尾を返す。失敗し、その間に断った通信があれば、末尾に書き足す。 */
  async exec(command: string, { env, ...limits }: ExecOptions = {}): Promise<ExecResult> {
    this.services.touch();
    this.recentlyDenied.clear();
    const r = await this.runCommand(this.opts.signal, (signal) =>
      docker(["exec", ...envArgs(env), this.name, ...this.command([SHELL, "-c", command])], { signal, onLine: this.opts.onLine, ...limits }));
    if (r.code === 0 && !r.timedOut) return r;
    await sleep(200); // 断った記録は別のコンテナから届くので、少し待つ
    return this.recentlyDenied.size === 0 ? r : { ...r, tail: `${r.tail}\n${deniedMessage([...this.recentlyDenied])}` };
  }

  /** 設定漏れに気づけるよう、断った宛先を初めてのときに知らせる */
  private onDenied(target: string): void {
    if (this.recentlyDenied.size < MAX_DENIED) this.recentlyDenied.add(target);
    if (this.denied.has(target) || this.denied.size >= MAX_DENIED) return;
    this.denied.add(target);
    this.opts.warn(deniedMessage([target]));
  }

  /** シェルを通さずにコマンドを実行し、標準出力の全体も返す。出力は onLine に流さない。 */
  async execFile(argv: string[], opts: ExecFileOptions): Promise<DockerResult> {
    this.services.touch();
    return this.runCommand(opts.signal ?? this.opts.signal, (signal) =>
      docker(["exec", "-i", ...envArgs(opts.env), this.name, ...this.command(argv)], { signal, input: opts.input }));
  }

  private command(argv: string[]): string[] {
    return this.composerAuth ? withComposerAuth(SHELL, argv) : argv;
  }

  /** 作業用コンテナでコマンドを実行する。中継か出口が落ちていれば、コマンドの結果によらず、その失敗にする。 */
  private async runCommand(signal: AbortSignal, run: (signal: AbortSignal) => Promise<DockerResult>): Promise<DockerResult> {
    const down = this.down.signal;
    signal.throwIfAborted();
    down.throwIfAborted();
    try {
      const r = await this.explainLimits(() => run(AbortSignal.any([signal, down])));
      if (r.code !== 0) down.throwIfAborted();
      return r;
    } catch (e) {
      if (!signal.aborted) down.throwIfAborted();
      throw e;
    }
  }

  /** 失敗したコマンドの間に上限に達していれば、出力の末尾に説明を足す。無いと、`Killed` や `Cannot fork` だけでは原因が分からない */
  private async explainLimits(run: () => Promise<DockerResult>): Promise<DockerResult> {
    const { signal, stack } = this.opts;
    const before = await readLimitHits(this.name, signal);
    const r = await run();
    if (r.code === 0 && !r.timedOut) return r;
    const messages = await limitMessages(this.name, before, t("作業用コンテナ", "The work container"), stack.limits, "limits", signal);
    return messages.length ? { ...r, tail: [r.tail, ...messages].join("\n") } : r;
  }

  /** サービスを空の状態に戻す。合否を決めるテストの直前に呼ぶ（D38） */
  async resetServices(): Promise<void> {
    await this.services.reset();
  }

  /** テストの間に落ちたサービスがあれば、SERVICE_FAILED にする */
  async assertServicesRunning(): Promise<void> {
    await this.services.assertRunning();
  }

  /** 作業用コンテナを再起動し、裏に残ったプロセスも含めてすべて止める。volume、作業ファイル、サービスは残る。 */
  async restart(): Promise<void> {
    await dockerOk(t("コンテナの再起動", "Restarting the container"), ["restart", "-t", "1", this.name], { signal: this.opts.signal });
    await this.writeCredentials();
  }

  /** registries と composerAuth の認証情報を書き込む。名前だけで起動すると、AI が PATH に置いた偽物が動くので、絶対パスを使う */
  private async writeCredentials(): Promise<void> {
    const write = (what: string, path: string, input: string) =>
      dockerOk(what, ["exec", "-i", this.name, SHELL, "-c", `/bin/cat > ${path}`], { input, signal: this.opts.signal });
    if (this.tokens.length) await write(t("レジストリの認証の設定", "Writing registry authentication settings"), REGISTRY_PRELOAD, preloadScript(this.tokens));
    if (this.composerAuth) await write(t("Composer の認証の設定", "Writing Composer authentication settings"), COMPOSER_AUTH_FILE, this.composerAuth);
  }

  /** この run のコンテナとネットワークをすべて消す。中のプロセスも止まる。中断の後始末で使うので、中断されていても実行する。 */
  async remove(): Promise<void> {
    this.stopProxy?.();
    this.stopEgress?.();
    await removeRunContainers(this.key);
  }

  private labels(kind: string): string[] {
    const { runId, outputDir } = this.opts.req;
    return [`${LABEL}.kind=${kind}`, `${RUN_LABEL}=${this.key}`, `${LABEL}.run-id=${runId}`, `${LABEL}.output-dir=${outputDir}`].flatMap((l) => ["--label", l]);
  }

  /** 足りない volume を作り、所有者を実行ユーザーに合わせる（作った直後は root のもの）。 */
  private async ensureVolumes(volumes: Volume[], image: string, uid: number, gid: number): Promise<void> {
    const { signal } = this.opts;
    const existing = new Set((await dockerOk(t("volume の確認", "Listing volumes"), ["volume", "ls", "-q"], { signal })).split("\n"));
    const created = volumes.filter((v) => !existing.has(v.name));
    // 空の volume に、前の volume での成功の記録を使わせない。作った後だと、その間に落ちたときに記録が残るので、作る前に消す
    if (created.some((v) => v.kind !== "cache")) forgetSetup(this.opts.req.outputDir);
    for (const v of created) {
      // 共通キャッシュは run のものではないので、run のラベルを付けない（run の掃除で消さないため）
      const labels = v.kind === "cache" ? ["--label", `${LABEL}.kind=cache`] : this.labels(v.kind);
      await dockerOk(t("volume の作成", "Creating a volume"), ["volume", "create", ...labels, v.name], { signal });
    }
    // 前回、作成と所有者の変更の間で落ちていることがあるので、毎回合わせる
    await dockerOk(t("volume の所有者の変更", "Changing the owner of volumes"), [
      "run", "--rm", "--network", "none", "--user", "0:0", "--cap-drop", "ALL", "--cap-add", "CHOWN", "--security-opt", "no-new-privileges",
      ...this.labels("chown"),
      ...volumes.flatMap((v, i) => ["--mount", mountArg({ type: "volume", source: v.name, target: `/snpa/${i}` })]),
      "--entrypoint", "chown", image, `${uid}:${gid}`, ...volumes.map((_, i) => `/snpa/${i}`),
    ], { signal });
  }

  /** 依存をインストールする。前回の成功時から何も変わっていなければ省く。失敗したら、そのコマンドと出力を返す。 */
  async setup(limits: Pick<ExecOptions, "timeoutMs" | "tailLines"> = {}): Promise<(ExecResult & { command: string }) | null> {
    const { req, stack, log } = this.opts;
    if (stack.setup.length === 0) return null;
    const path = join(req.outputDir, SETUP_HASH_FILE);
    const hash = () => setupHash(req.workdir, stack.lockfiles, [this.image, stack.setup, stack.env, this.depDirs]);
    if (stack.lockfiles.length > 0 && readOrNull(path) === hash()) {
      log(t("依存は前回のままなので、setup を省略します", "Dependencies are unchanged, so skipping setup"));
      return null;
    }
    forgetSetup(req.outputDir); // 途中で失敗したら、次回やり直す
    for (const command of stack.setup) {
      log(`setup: ${command}`);
      const r = await this.exec(command, limits);
      if (r.code !== 0 || r.timedOut) {
        const hints = [registryAuthHint(r.tail, stack.registries), composerAuthHint(r.tail, stack.composerAuth)].filter((h) => h !== null);
        return { ...r, tail: [r.tail, ...hints].join("\n"), command };
      }
    }
    writeFileSync(path, hash()); // setup がロックファイルを書き換えることもあるので、終わった後の内容で記録する
    return null;
  }
}

const deniedMessage = (targets: string[]) =>
  t(
    `許可していない宛先への通信を断りました: ${targets.join(", ")}（必要なら、stack.yaml の allowHosts に足してください。通せるのは HTTPS の 443 番だけです）`,
    `Refused traffic to a destination that is not allowed: ${targets.join(", ")} (if needed, add it to allowHosts in stack.yaml. Only HTTPS on port 443 can pass)`,
  );

function readOrNull(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}
