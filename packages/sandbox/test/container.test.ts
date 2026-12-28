import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it, mock } from "node:test";
import { readStatus, writeStatusAtomic } from "@snpa/common";
import { cleanRun, RunActiveError } from "../src/clean.js";
import { main } from "../src/cli.js";
import { cacheVolume, mountArg, runKey, type Sandbox } from "../src/container.js";
import { HELPER_IMAGE } from "../src/helper-container.js";
import { executeRun } from "../src/run.js";
import { checkResolutions, readSpec, renameAnswered, specAnalysisPrompt } from "../src/spec-analysis.js";
import { expandDepDirs, inspectClone, setupHash } from "../src/workspace.js";
import { blocker, cleanUp, clone, commitAll, failsWith, HOSTILE_PATH, ids, IMAGE, noDocker, ok, prepare, prepareAnalysis, sh, tmp } from "./container-helpers.js";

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

describe("Sandbox（実際の Docker）", { skip: noDocker }, () => {
  after(cleanUp);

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
    assert.equal((await s.exec("echo [$SNPA_TEST_VALUE]", { env: { SNPA_TEST_VALUE: "v1" } })).tail, "[v1]");
    assert.equal((await s.exec("echo [$SNPA_TEST_VALUE]")).tail, "[]");
    await s.remove();
  });

  it("時間切れなら timedOut で返し、再起動すると残ったプロセスが止まる。volume と中継への経路は残る", async () => {
    const p = prepare();
    const s = await p.start();
    const r = await s.exec("echo begin; touch /cache/kept; while true; do date +%s%N > tick; sleep 0.1; done", { timeoutMs: 1_500 });
    assert.deepEqual([r.timedOut, r.tail], [true, "begin"]);
    await s.restart();
    const tick = () => readFileSync(join(p.workdir, "tick"), "utf8");
    const before = tick();
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(tick(), before);
    assert.match((await s.exec("ls /cache/kept; wget -S -O- http://claude-proxy:8080/v1/models 2>&1")).tail, /kept[^]*403 Forbidden/);
    assert.equal((await s.exec("seq 100", { tailLines: 50 })).tail.split("\n").length, 50);
    await s.remove();
  });

  it("HOME に置いた偽の sh と sleep は、CLI の実行にも再起動にも使われない", async () => {
    const p = prepare({ env: { PATH: HOSTILE_PATH } });
    const s = await p.start();
    const fake = (name: string, body: string) => `printf '%s\\n' '#!/bin/busybox sh' '${body}' > ~/.local/bin/${name} && chmod +x ~/.local/bin/${name}`;
    const placed = await s.exec(`mkdir -p ~/.local/bin && ${fake("sh", "echo fake-sh")} && ${fake("sleep", "touch /work/fake-sleep-ran; exec /bin/busybox sleep \"$@\"")}`);
    assert.equal(placed.code, 0, placed.tail);
    const r = await s.exec("echo real; exit 3");
    assert.deepEqual([r.code, r.tail], [3, "real"]);
    await s.restart();
    assert.equal((await s.exec("echo again")).tail, "again");
    assert.equal(existsSync(join(p.workdir, "fake-sleep-ran")), false, "再起動で偽の sleep が動かない");
    await s.remove();
  });

  it("中継: 作業用コンテナから届き、許した要求だけを通す。本物の認証情報は docker inspect にも出ず、標準入力が閉じたら終わる", async () => {
    const p = prepare();
    const s = await p.start();
    const r = await s.exec("wget -S -O- http://claude-proxy:8080/v1/models 2>&1; env");
    assert.match(r.tail, /403 Forbidden/);
    assert.doesNotMatch(r.tail, /dummy-token/);
    // 外側のネットワークにいる無関係のコンテナからは使えない
    for (const name of ["proxy", "egress"]) {
      const ip = sh("docker", ["inspect", "--format", "{{.NetworkSettings.Networks.bridge.IPAddress}}", `snpa-${name}-${p.key}`]);
      assert.match(ip, /^\d+\./);
      const other = spawnSync("docker", ["run", "--rm", "--network", "bridge", IMAGE, "wget", "-T", "3", "-O-", `http://${ip}:8080/`], { encoding: "utf8" });
      assert.match(other.stderr, /refused/);
    }
    const all = ids(p.key, "ps");
    assert.equal(all.length, 3);
    assert.doesNotMatch(sh("docker", ["inspect", ...all]), /dummy-token/);
    const proxy = `snpa-proxy-${p.key}`;
    const state = () => sh("docker", ["inspect", "--format", "{{.State.Running}}", proxy]);
    assert.equal(state(), "true");
    (s as unknown as { stopProxy: () => void }).stopProxy(); // CLI が落ちたときと同じく、標準入力を閉じる
    const deadline = Date.now() + 10_000;
    while (state() === "true" && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    assert.equal(state(), "false");
    await s.remove();
    assert.deepEqual([ids(p.key, "ps"), ids(p.key, "network")], [[], []]);
  });

  it("中継か出口が落ちたら、実行中のコマンドを打ち切り、再試行できる失敗にする", async () => {
    assert.match(HELPER_IMAGE, /@sha256:[0-9a-f]{64}$/);
    for (const kind of ["proxy", "egress"]) {
      const p = prepare();
      const s = await p.start();
      try {
        const down = (e: unknown) => failsWith("PROXY_FAILED")(e) && (e as { retryable: boolean }).retryable && /実行中に止まりました/.test((e as Error).message);
        const begin = Date.now();
        const running = assert.rejects(kind === "proxy" ? s.execFile(["/bin/sleep", "60"], { input: "" }) : s.exec("sleep 60"), down);
        sh("docker", ["kill", `snpa-${kind}-${p.key}`]);
        await running;
        assert.ok(Date.now() - begin < 20_000);
        await assert.rejects(s.exec("true"), down, "後のコマンドも実行しない");
      } finally {
        await s.remove();
      }
    }
  });

  it("外への通信: 許可した宛先にだけ、出口を通して届く。直接は、外・ホスト・名前解決のどれも届かない", async () => {
    // ホストで待ち受け、届いたかどうかを確かめる。Linux ではブリッジのアドレスからも届きうるので、すべてで待つ
    let reached = 0;
    const server = createServer((c) => (reached++, c.destroy())).listen(0, "0.0.0.0");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    const lan = Object.values(networkInterfaces()).flat().find((i) => i?.family === "IPv4" && !i.internal)?.address ?? "192.168.65.254";
    const p = prepare({ allowHosts: ["registry.npmjs.org"] });
    const s = await p.start();
    try {
      const connect = async (host: string, target: number) => (await s.exec(`nc -w 3 ${host} ${target} </dev/null`)).code;
      const subnet = sh("docker", ["network", "inspect", "--format", "{{(index .IPAM.Config 0).Subnet}}", `snpa-net-${p.key}`]);
      const gateway = subnet.replace(/\.\d+\/\d+$/, ".1");
      for (const host of ["host.docker.internal", "192.168.65.254", "172.17.0.1", gateway, lan]) assert.notEqual(await connect(host, port), 0, host);
      assert.equal(reached, 0);
      assert.notEqual(await connect("1.1.1.1", 443), 0);
      assert.notEqual((await s.exec("nslookup -timeout=2 registry.npmjs.org")).code, 0, "名前に載せて送り出せない");

      const via = async (target: string) => (await s.exec(`printf 'CONNECT ${target} HTTP/1.1\\r\\n\\r\\n' | nc -w 10 egress-proxy 8080 | head -1; exit 1`)).tail;
      assert.match(await via("registry.npmjs.org:443"), /^HTTP\/1\.1 200 /);
      for (const target of ["example.com:443", "registry.npmjs.org:80", `${lan}:${port}`]) {
        const tail = await via(target);
        assert.match(tail, /^HTTP\/1\.1 403 /);
        assert.ok(tail.includes(`断りました: ${target}（`), tail);
        await via(target);
      }
      assert.equal(p.warnings.length, 3, "同じ宛先は 1 回だけ知らせる");
      assert.equal(reached, 0);
    } finally {
      server.close();
      await s.remove();
    }
  });

  it("setup が許可していない宛先に通信して失敗したら、宛先と直し方を出す", async () => {
    const p = prepare({ setup: ["wget -T 5 -O- http://registry.example.com/x"] });
    await assert.rejects(p.start(), (e: Error) => failsWith("SETUP_FAILED")(e) && /registry\.example\.com:80（.*allowHosts/.test(e.message));
    assert.deepEqual([ids(p.key, "ps"), ids(p.key, "network")], [[], []]);
  });

  it("setup はロックファイルが変わったときと volume が消えたときだけやり直す。残ったコンテナは次の起動で消す", async () => {
    const p = prepare();
    const setups = async (s: Sandbox) => (await s.exec("wc -l < /cache/setups")).tail.trim();
    const first = await p.start();
    await first.exec("touch node_modules/kept");
    const second = await p.start(); // first を消さずに起動する
    assert.equal(ids(p.key, "ps").length, 3, "作業用、中継用、出口");
    assert.equal(await setups(second), "1");
    assert.equal((await second.exec("test -e node_modules/kept")).code, 0, "依存を引き継ぐ");
    writeFileSync(join(p.workdir, "lock"), "2");
    const third = await p.start();
    assert.equal(await setups(third), "2");
    await third.remove();
    const deps = ids(p.key, "volume").filter((v) => v.startsWith("snpa-deps-"));
    assert.equal(deps.length, 1);
    sh("docker", ["volume", "rm", ...deps]);
    const fourth = await p.start();
    assert.equal(await setups(fourth), "3");
    await fourth.remove();
  });

  for (const [how, removeVolumes] of [
    [" clean で", async (p: ReturnType<typeof prepare>) => void (await cleanRun(p.req.outputDir))],
    ["手で", async (p: ReturnType<typeof prepare>) => void sh("docker", ["volume", "rm", ...ids(p.key, "volume")])],
  ] as const) {
    it(`専用 volume を${how}消し、作り直した直後に失敗しても、次の起動で setup を省かない`, async () => {
      const p = prepare({ setup: ["echo run >> /cache/setups", "touch node_modules/installed"] });
      await (await p.start()).remove();
      await removeVolumes(p);
      // 同名のネットワークを先に作り、volume を作った後、setup の前で失敗させる
      const network = `snpa-net-${p.key}`;
      sh("docker", ["network", "create", network]);
      try {
        await assert.rejects(p.start(), /ネットワークの作成/);
      } finally {
        sh("docker", ["network", "rm", network]);
      }
      assert.equal(ids(p.key, "volume").length, 2, "volume は作り直されている");
      const s = await p.start();
      assert.equal((await s.exec("test -e node_modules/installed")).code, 0, "依存が入っている");
      assert.equal((await s.exec("wc -l < /cache/setups")).tail.trim(), "2");
      await s.remove();
    });
  }

  it("メモリとプロセス数に上限を付け、達したら失敗の説明に書く", async () => {
    const p = prepare({ limits: { memory: "64m", pids: 64 } });
    const s = await p.start();
    try {
      const limits = (name: string) => sh("docker", ["inspect", "--format", "{{.HostConfig.Memory}} {{.HostConfig.MemorySwap}} {{.HostConfig.PidsLimit}}", name]);
      const mb = 1024 * 1024;
      assert.equal(limits(s.name), `${64 * mb} ${64 * mb} 64`, "swap は使わせない");
      for (const kind of ["proxy", "egress"]) assert.equal(limits(`snpa-${kind}-${p.key}`), `${256 * mb} ${256 * mb} 128`);

      const eat = "tail -c 200000000 /dev/zero | tail -c 200000000 > /dev/null";
      const oom = await s.exec(`set -o pipefail; ${eat}`);
      assert.notEqual(oom.code, 0);
      assert.match(oom.tail, /作業用コンテナがメモリの上限（64m）に達し.*limits\.memory/);
      const fork = await s.exec("for i in $(seq 100); do sleep 5 > /dev/null 2>&1 & done; wait");
      const raw = spawnSync("docker", ["exec", s.name, "/bin/cat", "/sys/fs/cgroup/pids.events"], { encoding: "utf8" });
      assert.notEqual(fork.code, 0);
      assert.match(fork.tail, /作業用コンテナがプロセス数の上限（64）に達し.*limits\.pids/, `${fork.tail}\n回数の読み取り: ${raw.status} ${raw.stdout}${raw.stderr}`);
      await s.restart();
      assert.doesNotMatch((await s.exec("echo ふつうの失敗; exit 1")).tail, /上限/, "前のコマンドで達したことは書かない");
      const claude = await s.execFile(["/bin/sh", "-c", `set -o pipefail; ${eat}`], { input: "" });
      assert.match(claude.tail, /メモリの上限/);
    } finally {
      await s.remove();
    }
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

    const cli = async () => {
      let output = "";
      const log = mock.method(console, "log", (s: string) => void (output += `${s}\n`));
      try {
        assert.equal(await main(["clean", "--output-dir", p.req.outputDir]), 0);
      } finally {
        log.mock.restore();
      }
      return output;
    };
    assert.ok((await cli()).includes(`rm -rf ${p.root}\n`), "人用の run では、残したファイルの消し方を示す");
    writeFileSync(join(p.root, "state.json"), "{}");
    assert.doesNotMatch(await cli(), /rm -rf/, "オーケストレーターの run では示さない");
  });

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

  it("run 全体: 起動時の setup が上限までに終わらなければ、再試行できる失敗にして、コンテナを消す", async () => {
    const p = prepareAnalysis(ok([]), { commandTimeoutMs: 1_500, stack: { setup: ["echo begin; sleep 300"] } });
    const at = Date.now();
    assert.equal(await p.run(), 10);
    assert.ok(Date.now() - at < 60_000);
    const { code, message } = p.status().error!;
    assert.equal(code, "SETUP_FAILED");
    assert.match(message, /1\.5 秒以内に終わりませんでした: echo begin; sleep 300\nbegin/);
    assert.deepEqual(ids(p.key, "ps"), []);
    assert.equal(existsSync(join(p.req.outputDir, "setup-hash")), false, "次回やり直す");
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
    assert.equal(await executeRun({ ...p.req, github: undefined }, { flow: p.flow }), 30);
    assert.equal(readStatus(p.req.outputDir)!.error!.code, "GITHUB_NOT_CONFIGURED");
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
