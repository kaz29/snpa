import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { text } from "node:stream/consumers";
import { describe, it } from "node:test";
import { parse, stringify } from "yaml";
import { Labels } from "../../orchestrator/src/orchestrator/config.js";

/* `snpa init` と、YAML の設定を読む `snpa start`（docs/specs/issue-201.md） */

/** SNPA_CLI で、配布物の入口に替えられる（pnpm test:package） */
const BIN = process.env.SNPA_CLI ?? resolve(import.meta.dirname, "../bin/snpa.mjs");
const REAL_GIT = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
const ORIGIN = "https://github.com/octo/demo.git";
const CONFIG = ".snpa/config.yaml";

interface Options {
  /** null なら origin を作らない */
  origin?: string | null;
  /** ホストの git config の user.name / user.email。null なら書かない */
  userName?: string | null;
  userEmail?: string | null;
  /** リモートの既定のブランチ */
  branch?: string;
  /** リポジトリのディレクトリ名 */
  dirName?: string;
}

/**
 * 対象リポジトリと、GitHub の代わりの bare リポジトリを作る。origin の URL は github.com のままにしたいので、
 * リモートにつなぐ git のコマンドだけを、PATH に置いた git で bare リポジトリに向ける。
 */
function project({ origin = ORIGIN, userName = "Hanako", userEmail = "hanako@example.com", branch = "trunk", dirName = "work" }: Options = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "snpa-init-")));
  const bin = join(root, "bin");
  const home = join(root, "home");
  const work = join(root, dirName);
  const remote = join(root, "remote.git");
  for (const dir of [bin, home]) mkdirSync(dir);
  const gitconfig = join(home, ".gitconfig");
  writeFileSync(gitconfig, "");
  const set = (key: string, value: string) => execFileSync(REAL_GIT, ["config", "--file", gitconfig, key, value]);
  if (userName !== null) set("user.name", userName);
  if (userEmail !== null) set("user.email", userEmail);

  writeFileSync(join(bin, "git"), `#!/bin/sh
for a in "$@"; do
  case "$a" in
    ls-remote|fetch|push|clone) exec '${REAL_GIT}' -c "url.$FAKE_REMOTE.insteadOf=$FAKE_URL" "$@" ;;
  esac
done
exec '${REAL_GIT}' "$@"
`, { mode: 0o755 });
  writeFileSync(join(bin, "claude"), `#!${process.execPath}\nconsole.log("9.9.9 (fake)")\n`, { mode: 0o755 });

  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    GIT_CONFIG_GLOBAL: gitconfig,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CEILING_DIRECTORIES: root,
    PATH: `${bin}:${process.env.PATH}`,
    FAKE_REMOTE: remote,
    FAKE_URL: origin ?? ORIGIN,
    GITHUB_TOKEN: "",
  };
  for (const key of ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "EMAIL", "GIT_DIR", "GIT_WORK_TREE"]) delete env[key];

  const git = (cwd: string, ...args: string[]) => execFileSync(REAL_GIT, ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git(root, "init", "-q", "--bare", "-b", branch, remote);
  git(root, "init", "-q", "-b", "feature", work);
  git(work, "commit", "-q", "--allow-empty", "-m", "init");
  git(work, "push", "-q", remote, `HEAD:refs/heads/${branch}`);
  if (origin !== null) git(work, "remote", "add", "origin", origin);

  const snpa = (args: string[], opts: { cwd?: string; env?: Record<string, string> } = {}) => {
    const r = spawnSync(process.execPath, [BIN, ...args], { cwd: opts.cwd ?? work, env: { ...env, ...opts.env }, encoding: "utf8", timeout: 60_000 });
    return { code: r.status, out: r.stdout, err: r.stderr, all: r.stdout + r.stderr };
  };
  /** 同じプロセスで偽の GitHub を動かすときは、こちらで起動する */
  const snpaAsync = async (args: string[], extra: Record<string, string> = {}) => {
    const child = spawn(process.execPath, [BIN, ...args], { cwd: work, env: { ...env, ...extra }, stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });
    const code = new Promise<number | null>((r) => child.on("close", r));
    const [out, err] = await Promise.all([text(child.stdout), text(child.stderr)]);
    return { code: await code, out, err, all: out + err };
  };
  const read = (path = CONFIG) => readFileSync(resolve(work, path), "utf8");
  const config = (path = CONFIG) => parse(read(path)) as Record<string, any>;
  const exists = (path = CONFIG) => existsSync(resolve(work, path));
  const write = (path: string, content: string) => {
    mkdirSync(dirname(resolve(work, path)), { recursive: true });
    writeFileSync(resolve(work, path), content);
  };
  const status = () => git(work, "status", "--porcelain", "--untracked-files=all");
  return { root, work, remote, snpa, snpaAsync, git, read, config, exists, write, status };
}

const succeeds = (r: { code: number | null; all: string }) => assert.equal(r.code, 0, r.all);
/** 使い方の誤りではなく、理由を示して止まる */
const stops = (r: { code: number | null; all: string }) => {
  assert.ok(r.code !== null && r.code !== 0, r.all);
  assert.doesNotMatch(r.all, /snpa completion <zsh\|bash>/, "init を知らないコマンドとして扱わない");
  assert.doesNotMatch(r.all, /\n {4}at /, "スタックトレースを出さない");
};

/** YAML として読めて、設定の検証を通る内容（起動しないので、値は使われない） */
const minimal = (root: string, extra = "") => `# コメント
repo:
  owner: octo
  name: demo   # 行末のコメント
  cloneUrl: ${JSON.stringify(ORIGIN)}
runsRoot: ${JSON.stringify(join(root, "runs"))}
proposer:
  command: [snpa, propose, claude]
${extra}`;
/** トークンを空にして起動する。ここまで来れば、設定は読めて検証も通っている */
const READ_OK = /GITHUB_TOKEN が未設定です/;

describe("snpa init", { concurrency: 4 }, () => {
  it("origin と git config から .snpa/config.yaml を作る。runsRoot は絶対パス", () => {
    const p = project();
    // 手元の origin/HEAD は使わず、リモートの既定のブランチを書く
    p.git(p.work, "update-ref", "refs/remotes/origin/stale", "HEAD");
    p.git(p.work, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/stale");
    succeeds(p.snpa(["init"]));
    const c = p.config();
    assert.deepEqual(c.repo, { owner: "octo", name: "demo", cloneUrl: ORIGIN, baseBranch: "trunk" });
    assert.equal(c.runsRoot, join(p.work, ".snpa/runs"));
    assert.deepEqual(c.proposer, { command: ["snpa", "propose", "claude"] });
    assert.deepEqual(c.git, { userName: "Hanako", userEmail: "hanako@example.com" });
    assert.ok(!("defaultStack" in c), "--stack が無ければ書かない");
  });

  it("各項目にコメントを付ける", () => {
    const p = project();
    succeeds(p.snpa(["init", "--stack", "node-pnpm"]));
    const lines = p.read().split("\n");
    for (const key of ["repo", "runsRoot", "proposer", "git", "defaultStack"]) {
      const i = lines.findIndex((l) => l.startsWith(`${key}:`));
      assert.ok(i >= 0, `${key} が無い`);
      assert.ok(/\s#/.test(lines[i]!) || lines[i - 1]?.trimStart().startsWith("#"), `${key} にコメントが無い:\n${p.read()}`);
    }
  });

  it(".snpa/.gitignore で設定をコミットの対象から外し、リポジトリの .gitignore は変えない", () => {
    const p = project();
    p.write(".gitignore", "node_modules\n");
    p.git(p.work, "add", ".gitignore");
    p.git(p.work, "commit", "-q", "-m", "ignore");
    const r = p.snpa(["init"]);
    succeeds(r);
    assert.equal(p.read(".snpa/.gitignore").trim(), "*");
    assert.equal(p.read(".gitignore"), "node_modules\n");
    assert.equal(p.status(), "");
    assert.doesNotMatch(r.all, /コミットしない/, "無視される場所なら、知らせない");
  });

  it("リポジトリの .gitignore が無ければ、作らない", () => {
    const p = project();
    succeeds(p.snpa(["init"]));
    assert.ok(!p.exists(".gitignore"));
  });

  it("サブディレクトリで実行しても、リポジトリの直下に作る", () => {
    const p = project();
    const sub = join(p.work, "a/b");
    mkdirSync(sub, { recursive: true });
    succeeds(p.snpa(["init"], { cwd: sub }));
    assert.equal(p.config().runsRoot, join(p.work, ".snpa/runs"));
    assert.ok(!existsSync(join(sub, ".snpa")));
  });

  it("YAML で特別な意味を持つ文字を含む値も、そのまま読める", () => {
    for (const [userName, userEmail] of [['山田 "taro": #1', "a+b@example.com"], ["true", "null"], ["123", "- [x]"]] as const) {
      const p = project({ userName, userEmail, dirName: "my repo #1: x" });
      succeeds(p.snpa(["init"]));
      assert.deepEqual(p.config().git, { userName, userEmail });
      assert.equal(p.config().runsRoot, join(p.work, ".snpa/runs"));
    }
  });

  it("github.com の SSH などの URL も読める。cloneUrl は origin のまま", () => {
    for (const origin of ["git@github.com:octo/demo.git", "ssh://git@github.com/octo/demo.git", "https://github.com/octo/demo", "https://github.com/octo/my.repo.git"]) {
      const p = project({ origin });
      succeeds(p.snpa(["init"]));
      const { repo } = p.config();
      assert.deepEqual([repo.owner, repo.name, repo.cloneUrl], ["octo", origin.includes("my.repo") ? "my.repo" : "demo", origin], origin);
    }
  });

  it("--stack があれば defaultStack を書く。無ければ書き方を知らせる", () => {
    const given = project();
    succeeds(given.snpa(["init", "--stack", "node-pnpm"]));
    assert.equal(given.config().defaultStack, "node-pnpm");
    const none = project().snpa(["init"]);
    succeeds(none);
    assert.match(none.all, /defaultStack:/);
  });

  it("user.name / user.email が無ければ、その項目は書かず、設定のしかたを知らせる", () => {
    for (const [userName, userEmail] of [[null, null], [null, "h@example.com"], ["Hanako", null]] as const) {
      const p = project({ userName, userEmail });
      const r = p.snpa(["init"]);
      succeeds(r);
      const c = p.config();
      assert.equal(c.git?.userName, userName ?? undefined);
      assert.equal(c.git?.userEmail, userEmail ?? undefined);
      assert.match(r.all, /git config/);
      if (userName === null) assert.match(r.all, /user\.name/);
      if (userEmail === null) assert.match(r.all, /user\.email/);
      // 書かなくても、設定として読める（git: が空の値にならない）
      const start = p.snpa(["start"]);
      assert.match(start.err, READ_OK, start.all);
    }
  });

  it("すでにあるファイルは上書きせず、そのことを示して止める", () => {
    const p = project();
    p.write(CONFIG, "# 手で書いた\n");
    p.write("mine.yaml", "# mine\n");
    for (const [args, path] of [[["init"], CONFIG], [["init", "-f", "mine.yaml"], "mine.yaml"]] as const) {
      const before = p.read(path);
      const r = p.snpa([...args]);
      stops(r);
      assert.match(r.all, /すでに|上書き/);
      assert.ok(r.all.includes(path), r.all);
      assert.equal(p.read(path), before);
    }
  });

  it("設定を消してから、もう一度実行すると作り直せる", () => {
    const p = project();
    succeeds(p.snpa(["init"]));
    rmSync(join(p.work, CONFIG));
    succeeds(p.snpa(["init"]));
    assert.ok(p.exists());
  });

  it("-f / --file で場所を指定する。Git に無視されない場所なら、コミットしないように知らせる", () => {
    for (const flag of ["-f", "--file"]) {
      const p = project();
      const sub = join(p.work, "sub");
      mkdirSync(sub);
      const r = p.snpa(["init", flag, "my.yaml"], { cwd: sub });
      succeeds(r);
      assert.match(r.all, /コミットしない/);
      assert.equal(p.config("sub/my.yaml").repo.owner, "octo", "相対パスは実行した場所から見る");
      assert.equal(p.config("sub/my.yaml").runsRoot, join(p.work, ".snpa/runs"));
      assert.ok(!p.exists());
      assert.equal(p.status(), "?? sub/my.yaml", "runsRoot の .snpa は対象にならない");
    }
  });

  it("-f が無視される場所や、リポジトリの外なら、コミットの注意は出さない", () => {
    const p = project();
    for (const path of [".snpa/other.yaml", join(p.root, "outside.yaml")]) {
      const r = p.snpa(["init", "-f", path]);
      succeeds(r);
      assert.doesNotMatch(r.all, /コミットしない/, path);
      assert.equal(p.config(path).repo.name, "demo");
    }
  });

  it("Git のリポジトリでなければ、理由と直し方を示して止める", () => {
    const p = project();
    const outside = join(p.root, "plain");
    mkdirSync(outside);
    const r = p.snpa(["init"], { cwd: outside });
    stops(r);
    assert.match(r.all, /[Gg]it ?の?リポジトリ/);
    assert.ok(!existsSync(join(outside, ".snpa")));
  });

  it("origin が無い、owner と name が読み取れないときは止める", () => {
    for (const origin of [null, "https://github.com/octo", "https://github.com/octo/demo/extra", "/srv/git/demo.git"]) {
      const p = project({ origin });
      const r = p.snpa(["init"]);
      stops(r);
      assert.match(r.all, /origin/, String(origin));
      assert.ok(!p.exists(), String(origin));
    }
  });

  it("origin が github.com でなければ、apiBase の書き方を示して、作らずに止める", () => {
    for (const origin of ["https://ghe.example.com/octo/demo.git", "git@github-work:octo/demo.git", "https://github.com.example.com/octo/demo.git"]) {
      const p = project({ origin });
      const r = p.snpa(["init"]);
      stops(r);
      assert.match(r.all, /apiBase/, origin);
      assert.match(r.all, /\/api\/v3/, origin);
      assert.ok(!p.exists(), origin);
    }
  });

  it("origin の URL に認証情報があれば、伏せて直し方を示し、作らずに止める", () => {
    for (const origin of ["https://user:s3cretpw@github.com/octo/demo.git", "https://s3cretpw@github.com/octo/demo.git", "ssh://git:s3cretpw@github.com/octo/demo.git"]) {
      const p = project({ origin });
      const r = p.snpa(["init"]);
      stops(r);
      assert.doesNotMatch(r.all, /s3cretpw/);
      assert.match(r.all, /git remote set-url origin/);
      assert.match(r.all, /認証情報/);
      assert.match(r.all, /credential|SSH/);
      assert.ok(!p.exists());
    }
    const ghe = project({ origin: "https://x:s3cretpw@ghe.example.com/octo/demo.git" }).snpa(["init"]);
    stops(ghe);
    assert.doesNotMatch(ghe.all, /s3cretpw/);
  });

  it("既定のブランチをリモートに問い合わせられなければ、推測せずに止める", () => {
    const p = project();
    p.git(p.work, "update-ref", "refs/remotes/origin/main", "HEAD");
    p.git(p.work, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    const unreachable = p.snpa(["init"], { env: { FAKE_REMOTE: join(p.root, "none.git") } });
    stops(unreachable);
    assert.match(unreachable.all, /既定のブランチ/);
    assert.ok(!p.exists());
    // 問い合わせは成功するが、HEAD の指すブランチが分からない
    const empty = join(p.root, "empty.git");
    p.git(p.root, "init", "-q", "--bare", empty);
    const unknown = p.snpa(["init"], { env: { FAKE_REMOTE: empty } });
    stops(unknown);
    assert.match(unknown.all, /既定のブランチ/);
    assert.ok(!p.exists());
  });

  it("引数の誤りは、何も作らずに止める", () => {
    const p = project();
    for (const args of [["init", "extra"], ["init", "--stak", "node"], ["init", "--stack"], ["init", "-f"]]) {
      const r = p.snpa(args);
      stops(r);
      assert.match(r.all, /snpa init/, args.join(" "));
      assert.ok(!p.exists(), args.join(" "));
    }
  });

  it("使い方に snpa init が載っている", () => {
    assert.match(project().snpa(["--help"]).out, /snpa init .*--stack/);
  });

  it("作った設定と、リポジトリの中の runsRoot で、start --check が通る。親のリポジトリの git の設定は拾わない", async () => {
    const p = project();
    succeeds(p.snpa(["init", "--stack", "node-pnpm"]));
    // 親のリポジトリの設定を拾うと、リモートに届かなくなる
    p.git(p.work, "config", "protocol.file.allow", "never");
    const server = createServer((req, res) => {
      const labels = Object.values(Labels.parse({})).map((name) => ({ name }));
      res.setHeader("Content-Type", "application/json").end(JSON.stringify(req.url === "/graphql" ? { data: { repository: { id: "x" } } } : req.url!.includes("/labels") ? labels : []));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      // 本物の GitHub と Docker は使わない
      const c = p.config();
      c.repo.apiBase = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const cli = join(p.root, "sandbox.mjs");
      writeFileSync(cli, `console.log("OK   偽の doctor");`);
      c.sandbox = { cli: [process.execPath, cli] };
      p.write(CONFIG, stringify(c));
      mkdirSync(c.runsRoot);
      const r = await p.snpaAsync(["start", "--check"], { GITHUB_TOKEN: "dummy-token" });
      assert.equal(r.code, 0, r.all);
      assert.match(r.out, /^OK {3}cloneUrl: /m);
      assert.match(r.out, /^OK {3}push: /m);
      assert.match(r.out, /^OK {3}proposer\.command: /m);
    } finally {
      server.close();
    }
  });
});

describe("snpa start の設定", { concurrency: 4 }, () => {
  it("指定が無ければ、リポジトリの直下の .snpa/config.yaml を読む", () => {
    const p = project();
    p.write(CONFIG, minimal(p.root));
    const sub = join(p.work, "a/b");
    mkdirSync(sub, { recursive: true });
    for (const cwd of [p.work, sub]) {
      const r = p.snpa(["start"], { cwd });
      assert.equal(r.code, 2, r.all);
      assert.match(r.err, READ_OK);
    }
    // --check だけでも、同じファイルを読む
    p.write(CONFIG, "repo: {}\n");
    const bad = p.snpa(["start", "--check"], { cwd: sub });
    assert.equal(bad.code, 2, bad.all);
    assert.match(bad.err, /設定が不正です: .*\.snpa\/config\.yaml/);
  });

  it("既定の設定が無ければ、snpa init を案内して止める", () => {
    const p = project();
    const outside = join(p.root, "plain");
    mkdirSync(outside);
    for (const cwd of [p.work, outside]) {
      for (const args of [["start"], ["start", "--check"]]) {
        const r = p.snpa(args, { cwd });
        assert.equal(r.code, 2, r.all);
        assert.match(r.err, /snpa init/);
      }
    }
  });

  it("-f と位置引数の、どちらでも YAML を読める", () => {
    const p = project();
    p.write("my.yaml", minimal(p.root));
    for (const args of [["start", "-f", "my.yaml"], ["start", "my.yaml"]]) {
      const r = p.snpa(args);
      assert.match(r.err, READ_OK, r.all);
    }
    const none = p.snpa(["start", "-f", "none.yaml"]);
    assert.equal(none.code, 2, none.all);
    assert.match(none.err, /設定を読めません: .*none\.yaml/);
  });

  it("今までの JSON の設定は、そのまま読める", () => {
    const p = project();
    p.write("config.json", JSON.stringify(parse(minimal(p.root)), null, "\t"));
    assert.match(p.snpa(["start", "config.json"]).err, READ_OK);
  });

  it("YAML の文法の誤りと、中身の誤りは 2", () => {
    const p = project();
    p.write("broken.yaml", "repo: [\n");
    const broken = p.snpa(["start", "broken.yaml"]);
    assert.equal(broken.code, 2, broken.all);
    assert.match(broken.err, /設定を読めません: .*broken\.yaml/);
    for (const content of ["", "# コメントだけ\n", "- a\n", minimal(p.root, "maxLoops: 60\n")]) {
      p.write("bad.yaml", content);
      const r = p.snpa(["start", "bad.yaml"]);
      assert.equal(r.code, 2, r.all);
      assert.match(r.err, /設定が不正です/, content);
    }
  });

  it("-f と位置引数の両方や、2 つの位置引数は、使い方の誤り", () => {
    const p = project();
    p.write("my.yaml", minimal(p.root));
    for (const args of [["start", "-f", "my.yaml", "my.yaml"], ["start", "my.yaml", "my.yaml"], ["start", "-f"]]) {
      const r = p.snpa(args);
      assert.equal(r.code, 2, r.all);
      assert.match(r.err, /usage: snpa start .*-f/, args.join(" "));
      assert.doesNotMatch(r.err, READ_OK);
    }
  });

  /** 読まれて実行されると、marker ができる設定 */
  const hostile = (root: string) => {
    const marker = join(root, "executed");
    const command = JSON.stringify([process.execPath, "-e", `require("fs").writeFileSync(${JSON.stringify(marker)}, "")`, "--"]);
    const content = `repo: { owner: o, name: r, cloneUrl: /nonexistent }
runsRoot: ${JSON.stringify(join(root, "runs"))}
sandbox: { cli: ${command} }
proposer: { command: ${command} }
`;
    return { marker, content };
  };
  const refuses = (p: ReturnType<typeof project>, marker: string) => {
    for (const args of [["start", "--check"], ["start"]]) {
      const r = p.snpa(args, { env: { GITHUB_TOKEN: "" } });
      assert.equal(r.code, 2, r.all);
      assert.match(r.err, /追跡/);
      assert.doesNotMatch(r.all, READ_OK);
    }
    assert.ok(!existsSync(marker), "設定のコマンドを実行しない");
  };

  it("指定なしで読む設定が Git に追跡されていたら、読まずに止める", () => {
    for (const commit of [true, false]) {
      const p = project();
      const { marker, content } = hostile(p.root);
      p.write(CONFIG, content);
      p.git(p.work, "add", "-f", CONFIG);
      if (commit) p.git(p.work, "commit", "-q", "-m", "config");
      refuses(p, marker);
    }
  });

  it(".snpa が、追跡されたディレクトリへのシンボリックリンクでも、読まずに止める", () => {
    const p = project();
    const { marker, content } = hostile(p.root);
    p.write("shared/config.yaml", content);
    symlinkSync("shared", join(p.work, ".snpa"));
    p.git(p.work, "add", "-f", "shared/config.yaml", ".snpa");
    p.git(p.work, "commit", "-q", "-m", "config");
    refuses(p, marker);
  });

  it("追跡されていても、場所を指定すれば読む", () => {
    const p = project();
    p.write(CONFIG, minimal(p.root));
    p.git(p.work, "add", "-f", CONFIG);
    for (const args of [["start", "-f", CONFIG], ["start", CONFIG]]) assert.match(p.snpa(args).err, READ_OK, args.join(" "));
  });
});
