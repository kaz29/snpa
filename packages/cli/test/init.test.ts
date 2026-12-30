import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { text } from "node:stream/consumers";
import { describe, it } from "node:test";
import { parse, stringify } from "yaml";
import { Labels } from "../../orchestrator/src/orchestrator/config.js";

/* `snpa init` と、YAML の設定を読む `snpa start`（docs/specs/issue-201.md）。`--project` は docs/specs/issue-207.md */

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
    ls-files)
      # FAKE_LS_FILES_FAIL の場所で動かした ls-files だけを失敗させる
      case "$(pwd -P)" in "\${FAKE_LS_FILES_FAIL:-//}") echo 'fatal: index file corrupt' >&2; exit 128 ;; esac ;;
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
  return { root, home, work, remote, snpa, snpaAsync, git, read, config, exists, write, status };
}

const succeeds = (r: { code: number | null; all: string }) => assert.equal(r.code, 0, r.all);
/** 使い方の誤りではなく、理由を示して止まる */
const stops = (r: { code: number | null; all: string }) => {
  assert.ok(r.code !== null && r.code !== 0, r.all);
  assert.doesNotMatch(r.all, /snpa completion <zsh\|bash>/, "init を知らないコマンドとして扱わない");
  assert.doesNotMatch(r.all, /\n {4}at /, "スタックトレースを出さない");
};

/** 省く理由。ſ（U+017F）と s を同じ名前とみなす場所（macOS など）なら false */
const SKIP_UNLESS_FOLDS = (() => {
  const dir = mkdtempSync(join(tmpdir(), "snpa-fold-"));
  try {
    writeFileSync(join(dir, "\u017f"), "");
    return existsSync(join(dir, "s")) ? false : "このファイルシステムは、ſ と s を別の名前とみなす";
  } finally {
    rmSync(dir, { recursive: true });
  }
})();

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

  it("URL として解析できなくても、認証情報は表示せず、作らずに止める", () => {
    // パスワードやトークンに、エンコードしていない記号がある
    for (const userinfo of [
      "x:s3cret/tailpw",
      "x:s3cret/mid/tailpw",
      "x:s3cret/mid@tailpw",
      "x:s3cret#tailpw",
      "x:s3cret?tailpw",
      "x:s3cret/ta il'pw\"end",
      "x:12345/tailpw",
    ]) {
      for (const scheme of ["https", "ssh"]) {
        const origin = `${scheme}://${userinfo}@github.com/octo/demo.git`;
        const p = project({ origin });
        const r = p.snpa(["init"]);
        stops(r);
        assert.doesNotMatch(r.all, /s3cret|tailpw|12345/, origin);
        assert.match(r.all, /origin/, origin);
        assert.ok(!p.exists(), origin);
      }
    }
  });

  it("区切りがずれる URL や、? や # のある URL でも、認証情報は表示せず、作らずに止める", () => {
    for (const origin of [
      // パスワードの @ の後に / があると、パスワードの残りがホストとパスに見える
      "https://x:s3cret@mid/tailpw@github.com/octo/demo.git",
      "ssh://x:s3cret@mid/tailpw@github.com/octo/demo.git",
      "x:s3cret@mid/tailpw@github.com:octo/demo.git",
      "https://x:s3cret@mid?tailpw@github.com/octo/demo.git",
      "https://x:s3cret@github.com/octo/demo.git?token=tailpw",
      "https://x:s3cret@github.com/octo/demo.git#tailpw",
      "ssh://git:s3cret@github.com/octo/demo.git?token=tailpw",
    ]) {
      const p = project({ origin });
      const r = p.snpa(["init"]);
      stops(r);
      assert.doesNotMatch(r.all, /s3cret|mid|tailpw/, origin);
      assert.match(r.all, /git remote set-url origin/, origin);
      assert.ok(!p.exists(), origin);
    }
  });

  it("追跡されている既定の設定は、消してあっても、作り直さずに止める", () => {
    const p = project();
    p.write(CONFIG, "# リポジトリの設定\n");
    p.git(p.work, "add", "-f", CONFIG);
    p.git(p.work, "commit", "-q", "-m", "config");
    rmSync(join(p.work, CONFIG));
    const r = p.snpa(["init"]);
    stops(r);
    assert.match(r.all, /追跡/);
    assert.ok(!p.exists());
    assert.ok(!p.exists(".snpa/.gitignore"));
  });

  it("既定の設定が追跡されていても、-f で別の場所には作れる", () => {
    const p = project();
    p.write(CONFIG, "# リポジトリの設定\n");
    p.git(p.work, "add", "-f", CONFIG);
    p.git(p.work, "commit", "-q", "-m", "config");
    const out = join(p.root, "mine.yaml");
    succeeds(p.snpa(["init", "-f", out]));
    assert.equal(p.config(out).repo.name, "demo");
    assert.equal(p.read(), "# リポジトリの設定\n", "追跡されている設定は変えない");
    assert.match(p.snpa(["start", "-f", out]).err, READ_OK);
  });

  it(".snpa 自体が追跡されていたら、-f があっても作らずに止める（runsRoot の場所をリポジトリに決めさせない）", () => {
    const p = project();
    const elsewhere = join(p.root, "elsewhere");
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, join(p.work, ".snpa"));
    p.git(p.work, "add", "-f", ".snpa");
    p.git(p.work, "commit", "-q", "-m", "link");
    const out = join(p.root, "mine.yaml");
    for (const args of [["init"], ["init", "-f", out]]) {
      const r = p.snpa(args);
      stops(r);
      assert.match(r.all, /追跡/);
      assert.ok(!existsSync(out), args.join(" "));
      assert.ok(!existsSync(join(elsewhere, CONFIG.slice(".snpa/".length))));
      assert.ok(!existsSync(join(elsewhere, ".gitignore")));
    }
  });

  it(".snpa/runs が追跡されていたら、-f の有無によらず、作らずに止める", () => {
    const p = project();
    const elsewhere = join(p.root, "elsewhere");
    mkdirSync(elsewhere);
    mkdirSync(join(p.work, ".snpa"));
    symlinkSync(elsewhere, join(p.work, ".snpa/runs"));
    p.git(p.work, "add", "-f", ".snpa/runs");
    p.git(p.work, "commit", "-q", "-m", "link");
    const out = join(p.root, "mine.yaml");
    for (const args of [["init"], ["init", "-f", out]]) {
      const r = p.snpa(args);
      stops(r);
      assert.match(r.all, /\.snpa\/runs が Git に追跡/);
      assert.ok(!existsSync(out), args.join(" "));
      assert.ok(!p.exists(), args.join(" "));
      assert.ok(!p.exists(".snpa/.gitignore"), args.join(" "));
      assert.deepEqual(readdirSync(elsewhere), []);
    }
  });

  it("OS が .snpa や .snpa/runs と同じ名前とみなす、別の文字の名前で追跡されていても、作らずに止める", { skip: SKIP_UNLESS_FOLDS }, () => {
    for (const link of [".\u017fnpa", ".\u017fnpa/runs", ".snpa/run\u017f"]) {
      const p = project();
      const elsewhere = join(p.root, "elsewhere");
      mkdirSync(elsewhere);
      mkdirSync(dirname(join(p.work, link)), { recursive: true });
      symlinkSync(elsewhere, join(p.work, link));
      p.git(p.work, "add", "-f", link);
      p.git(p.work, "commit", "-q", "-m", "link");
      const out = join(p.root, "mine.yaml");
      for (const args of [["init"], ["init", "-f", out]]) {
        const r = p.snpa(args);
        stops(r);
        assert.match(r.all, /追跡/, link);
        assert.ok(!existsSync(out), link);
        assert.ok(!p.exists(), link);
        assert.deepEqual(readdirSync(elsewhere), [], link);
      }
    }
  });

  it("追跡されているかを確かめられなければ、作らずに止める", () => {
    const p = project();
    const r = p.snpa(["init"], { env: { FAKE_LS_FILES_FAIL: p.work } });
    stops(r);
    assert.match(r.all, /index file corrupt/);
    assert.ok(!p.exists());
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
  const refuses = (p: ReturnType<typeof project>, marker: string, env: Record<string, string> = {}) => {
    for (const args of [["start", "--check"], ["start"]]) {
      const r = p.snpa(args, { env: { GITHUB_TOKEN: "", ...env } });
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

  it("大文字と小文字だけが違う名前で追跡されていても、読まずに止める", () => {
    // 大文字と小文字を区別しない場所では、この名前のファイルが .snpa/config.yaml として読まれる
    for (const name of [".SNPA/Config.yaml", ".snpa/CONFIG.YAML", ".Snpa/config.yaml"]) {
      const p = project();
      const { marker, content } = hostile(p.root);
      p.write(CONFIG, content);
      const blob = p.git(p.work, "hash-object", "-w", CONFIG);
      p.git(p.work, "update-index", "--add", "--cacheinfo", `100644,${blob},${name}`);
      refuses(p, marker);
    }
  });

  it("OS が .snpa と同じ名前とみなす、別の文字の名前のリンクが追跡されていても、読まずに止める", { skip: SKIP_UNLESS_FOLDS }, () => {
    const p = project();
    const { marker, content } = hostile(p.root);
    // リンクの先は、どのリポジトリでもない場所
    const elsewhere = join(p.root, "elsewhere");
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, "config.yaml"), content);
    symlinkSync(elsewhere, join(p.work, ".\u017fnpa"));
    p.git(p.work, "add", "-f", ".\u017fnpa");
    p.git(p.work, "commit", "-q", "-m", "link");
    refuses(p, marker);
  });

  it("config.yaml が、追跡されたファイルへのシンボリックリンクなら、読まずに止める", () => {
    for (const trackLink of [true, false]) {
      const p = project();
      const { marker, content } = hostile(p.root);
      p.write("shared/settings.yaml", content);
      mkdirSync(join(p.work, ".snpa"));
      symlinkSync("../shared/settings.yaml", join(p.work, CONFIG));
      p.git(p.work, "add", "-f", "shared/settings.yaml", ...(trackLink ? [CONFIG] : []));
      p.git(p.work, "commit", "-q", "-m", "config");
      refuses(p, marker);
    }
  });

  /** content を config.yaml としてコミットしたリポジトリを dir に作る */
  const repositoryWith = (p: ReturnType<typeof project>, dir: string, content: string) => {
    mkdirSync(dir, { recursive: true });
    p.git(dir, "init", "-q", "-b", "main");
    writeFileSync(join(dir, "config.yaml"), content);
    p.git(dir, "add", "config.yaml");
    p.git(dir, "commit", "-q", "-m", "config");
  };
  const addSubmodule = (p: ReturnType<typeof project>, path: string, content: string) => {
    const source = join(p.root, "module");
    repositoryWith(p, source, content);
    p.git(p.work, "-c", "protocol.file.allow=always", "submodule", "add", "-q", source, path);
    p.git(p.work, "commit", "-q", "-m", "submodule");
  };

  it(".snpa がサブモジュールなら、読まずに止める", () => {
    const p = project();
    const { marker, content } = hostile(p.root);
    addSubmodule(p, ".snpa", content);
    refuses(p, marker);
  });

  it(".snpa がサブモジュールへのシンボリックリンクでも、読まずに止める", () => {
    const p = project();
    const { marker, content } = hostile(p.root);
    addSubmodule(p, "vendor", content);
    symlinkSync("vendor", join(p.work, ".snpa"));
    refuses(p, marker);
  });

  it(".snpa が入れ子のリポジトリで、設定がそこで追跡されていたら、読まずに止める", () => {
    const p = project();
    const { marker, content } = hostile(p.root);
    repositoryWith(p, join(p.work, ".snpa"), content);
    refuses(p, marker);
  });

  it("config.yaml が、ほかのリポジトリで追跡されたファイルへのシンボリックリンクなら、読まずに止める", () => {
    const p = project();
    const { marker, content } = hostile(p.root);
    const other = join(p.root, "other");
    repositoryWith(p, other, content);
    mkdirSync(join(p.work, ".snpa"));
    symlinkSync(join(other, "config.yaml"), join(p.work, CONFIG));
    refuses(p, marker);
  });

  it("config.yaml が、どのリポジトリでもない場所へのシンボリックリンクなら読む", () => {
    const p = project();
    const outside = join(p.root, "mine.yaml");
    writeFileSync(outside, minimal(p.root));
    mkdirSync(join(p.work, ".snpa"));
    symlinkSync(outside, join(p.work, CONFIG));
    const r = p.snpa(["start"]);
    assert.match(r.err, READ_OK, r.all);
  });

  it("追跡されているかを確かめられなければ、読まずに止める", () => {
    // リポジトリの確認の失敗と、リンクの先の確認の失敗
    for (const linked of [false, true]) {
      const p = project();
      const { marker, content } = hostile(p.root);
      const outside = join(p.root, "outside");
      mkdirSync(outside);
      mkdirSync(join(p.work, ".snpa"));
      if (linked) {
        writeFileSync(join(outside, "config.yaml"), content);
        symlinkSync(join(outside, "config.yaml"), join(p.work, CONFIG));
      } else p.write(CONFIG, content);
      refuses(p, marker, { FAKE_LS_FILES_FAIL: linked ? outside : p.work });
    }
  });

  it("追跡されていても、場所を指定すれば読む", () => {
    const p = project();
    p.write(CONFIG, minimal(p.root));
    p.git(p.work, "add", "-f", CONFIG);
    for (const args of [["start", "-f", CONFIG], ["start", CONFIG]]) assert.match(p.snpa(args).err, READ_OK, args.join(" "));
  });
});

/** 置き場（既定は $HOME/.snpa/projects）の、name の設定の場所 */
const projectConfig = (home: string, name: string) => join(home, ".snpa/projects", name, "config.yaml");
/** 対象リポジトリの作業ツリーにあるもの（.git は除く） */
const treeOf = (work: string) => (readdirSync(work, { recursive: true }) as string[]).filter((f) => f !== ".git" && !f.startsWith(".git/")).sort();

describe("snpa init --project", { concurrency: 4 }, () => {
  it("名前の既定は origin のリポジトリ名。~/.snpa/projects に作り、runsRoot はその下の runs の絶対パス", () => {
    // ディレクトリ名（work）ではなく、origin の名前を使う
    const p = project({ origin: "git@github.com:octo/order-api.git" });
    const r = p.snpa(["init", "--project"]);
    succeeds(r);
    const path = projectConfig(p.home, "order-api");
    assert.ok(r.all.includes(path), r.all);
    const c = p.config(path);
    assert.deepEqual(c.repo, { owner: "octo", name: "order-api", cloneUrl: "git@github.com:octo/order-api.git", baseBranch: "trunk" });
    assert.equal(c.runsRoot, join(p.home, ".snpa/projects/order-api/runs"));
    assert.deepEqual(c.proposer, { command: ["snpa", "propose", "claude"] });
    assert.deepEqual(c.git, { userName: "Hanako", userEmail: "hanako@example.com" });
    assert.ok(!("defaultStack" in c));
  });

  it("名前を指定できる。repo.name は origin のまま。--stack も使える", () => {
    for (const args of [["init", "--project", "orders", "--stack", "node-pnpm"], ["init", "--stack", "node-pnpm", "--project", "orders"]]) {
      const p = project();
      succeeds(p.snpa(args));
      const c = p.config(projectConfig(p.home, "orders"));
      assert.equal(c.repo.name, "demo");
      assert.equal(c.runsRoot, join(p.home, ".snpa/projects/orders/runs"));
      assert.equal(c.defaultStack, "node-pnpm");
      assert.ok(!existsSync(join(p.home, ".snpa/projects/demo")));
    }
  });

  it("対象リポジトリの中には何も書かない（サブディレクトリで実行しても）", () => {
    const p = project();
    const sub = join(p.work, "a/b");
    mkdirSync(sub, { recursive: true });
    const before = treeOf(p.work);
    succeeds(p.snpa(["init", "--project"]));
    succeeds(p.snpa(["init", "--project", "orders"], { cwd: sub }));
    assert.deepEqual(treeOf(p.work), before);
    assert.equal(p.status(), "");
    assert.ok(existsSync(projectConfig(p.home, "orders")));
  });

  it("作る場所が対象リポジトリの中なら、理由と直し方を示して止め、何も書かない", () => {
    const p = project({ dirName: "demo" });
    const sub = join(p.work, "sub");
    mkdirSync(sub);
    const link = join(p.root, "link");
    symlinkSync(p.work, link);
    const before = treeOf(p.work);
    // 最後の 1 つは、置き場はリポジトリの外だが、<置き場>/demo がリポジトリ自身になる
    for (const [dir, cwd] of [[".", p.work], [".", sub], ["new/projects", p.work], [p.work, p.work], [link, p.work], [join(link, "new"), p.work], ["..", p.work]] as const) {
      const r = p.snpa(["init", "--project", "--projects-dir", dir], { cwd });
      stops(r);
      assert.match(r.all, /対象リポジトリの中/, dir);
      assert.match(r.all, /--projects-dir/, dir);
      assert.deepEqual(treeOf(p.work), before, dir);
    }
    assert.equal(p.status(), "");
  });

  it("名前が対象リポジトリで始まるだけの、隣の場所には作れる", () => {
    const p = project();
    succeeds(p.snpa(["init", "--project", "--projects-dir", `${p.work}-projects`]));
    assert.ok(existsSync(join(`${p.work}-projects`, "demo/config.yaml")));
  });

  it("リポジトリに .snpa/config.yaml があっても作れる。元の設定は変えず、同時に動かさないことと移し方を案内する", () => {
    const p = project();
    succeeds(p.snpa(["init"]));
    const before = p.read();
    const r = p.snpa(["init", "--project"], { cwd: join(p.work, ".snpa") });
    succeeds(r);
    assert.equal(p.read(), before);
    const path = projectConfig(p.home, "demo");
    assert.equal(p.config(path).runsRoot, join(p.home, ".snpa/projects/demo/runs"));
    assert.match(r.all, /前の設定/);
    assert.match(r.all, /同時に動かさない/);
    assert.ok(r.all.includes(`mv ${join(p.work, CONFIG)} ${path}`), r.all);
  });

  it("リポジトリに .snpa/config.yaml が無ければ、前の設定の案内は出さない", () => {
    const r = project().snpa(["init", "--project"]);
    succeeds(r);
    assert.doesNotMatch(r.all, /前の設定/);
  });

  it("案内は snpa start --all --check。コミットの注意は出さない", () => {
    const r = project().snpa(["init", "--project"]);
    succeeds(r);
    assert.match(r.all, /snpa start --all --check/);
    assert.doesNotMatch(r.all, /snpa start --check|--projects-dir|コミットしない/);
  });

  it("--projects-dir で置き場所を変える。相対パスは実行した場所から見て、runsRoot は絶対パス。案内にも付ける", () => {
    const p = project();
    const sub = join(p.root, "elsewhere");
    mkdirSync(sub);
    for (const [dir, expected, name] of [[join(p.root, "my projects"), join(p.root, "my projects"), "a"], ["../elsewhere/rel", join(sub, "rel"), "b"]] as const) {
      const r = p.snpa(["init", "--project", name, "--projects-dir", dir]);
      succeeds(r);
      assert.equal(p.config(join(expected, name, "config.yaml")).runsRoot, join(expected, name, "runs"));
      assert.match(r.all, /snpa start --all --check --projects-dir /);
    }
    assert.ok(!existsSync(join(p.home, ".snpa")), "既定の置き場には作らない");
    assert.equal(p.status(), "");
  });

  it("すでに設定があれば、上書きせずに止め、別の名前を指定できることを示す", () => {
    const p = project();
    const path = projectConfig(p.home, "demo");
    p.write(path, "# 手で書いた\n");
    for (const args of [["init", "--project"], ["init", "--project", "demo"]]) {
      const r = p.snpa(args);
      stops(r);
      assert.match(r.all, /すでに|上書き/);
      assert.match(r.all, /別の名前/);
      assert.match(r.all, /--project /);
      assert.ok(r.all.includes(path), r.all);
      assert.equal(p.read(path), "# 手で書いた\n");
    }
    succeeds(p.snpa(["init", "--project", "demo-2"]));
  });

  it("設定の無いプロジェクトのディレクトリがあれば、そこに作る（移す前の runs が残っていてもよい）", () => {
    const p = project();
    const kept = join(p.home, ".snpa/projects/demo/runs/issue-1/keep");
    p.write(kept, "x");
    succeeds(p.snpa(["init", "--project"]));
    assert.equal(p.config(projectConfig(p.home, "demo")).repo.name, "demo");
    assert.equal(p.read(kept), "x");
  });

  it("使えない名前（空、/ を含む、. で始まる）は、理由を示して止め、何も作らない", () => {
    const p = project();
    const before = treeOf(p.work);
    for (const name of ["", "a/b", "/abs", "demo/", ".", "..", "../x", ".hidden"]) {
      const r = p.snpa(["init", "--project", name]);
      stops(r);
      assert.match(r.all, /名前/, JSON.stringify(name));
      assert.ok(!existsSync(join(p.home, ".snpa")), JSON.stringify(name));
    }
    assert.deepEqual(treeOf(p.work), before);
  });

  it("origin のリポジトリ名が . で始まるときは止め、名前を指定すれば作れる", () => {
    const p = project({ origin: "https://github.com/octo/.github.git" });
    const r = p.snpa(["init", "--project"]);
    stops(r);
    assert.match(r.all, /名前/);
    assert.ok(!existsSync(join(p.home, ".snpa")));
    succeeds(p.snpa(["init", "--project", "dotgithub"]));
    assert.equal(p.config(projectConfig(p.home, "dotgithub")).repo.name, ".github");
  });

  it("-f との併用は、使い方の誤り", () => {
    const p = project();
    const out = join(p.root, "mine.yaml");
    for (const args of [["init", "--project", "-f", out], ["init", "--file", out, "--project", "orders"]]) {
      const r = p.snpa(args);
      assert.equal(r.code, 2, r.all);
      assert.match(r.all, /一緒に|併用|同時に/, args.join(" "));
      assert.match(r.all, /snpa init/);
      assert.ok(!existsSync(out), args.join(" "));
      assert.ok(!existsSync(join(p.home, ".snpa")), args.join(" "));
    }
  });

  it("引数の誤りは、何も作らずに止める", () => {
    const p = project();
    const before = treeOf(p.work);
    for (const args of [
      ["init", "--project", "a", "b"],
      ["init", "--project", "--projects-dir"],
      ["init", "--project", "--projects-dir", ""],
      ["init", "--projects-dir", join(p.root, "dir")], // --project が無い
    ]) {
      const r = p.snpa(args);
      assert.equal(r.code, 2, r.all);
      assert.match(r.all, /snpa init .*--project/, args.join(" "));
      assert.deepEqual(treeOf(p.work), before, args.join(" "));
      assert.ok(!existsSync(join(p.home, ".snpa")), args.join(" "));
      assert.ok(!existsSync(join(p.root, "dir")), args.join(" "));
    }
  });

  it("origin が無い、github.com でないときは、置き場に何も作らずに止める", () => {
    for (const [origin, expected] of [[null, /origin がありません/], ["https://ghe.example.com/octo/demo.git", /apiBase/]] as const) {
      const p = project({ origin });
      const r = p.snpa(["init", "--project", "orders"]);
      stops(r);
      assert.match(r.all, expected);
      assert.ok(!existsSync(join(p.home, ".snpa")));
    }
  });

  it("使い方に --project と --projects-dir が載っている", () => {
    const p = project();
    const own = p.snpa(["init", "--help"]);
    succeeds(own);
    assert.match(own.out, /--project\b(?!s)/);
    assert.match(own.out, /--projects-dir/);
    assert.match(p.snpa(["--help"]).out, /snpa init .*--project\b/);
  });

  it("作った設定を、snpa start --all --check が読んで点検できる", async () => {
    const p = project();
    succeeds(p.snpa(["init", "--project", "orders", "--stack", "node-pnpm"]));
    const server = createServer((req, res) => {
      const labels = Object.values(Labels.parse({})).map((name) => ({ name }));
      res.setHeader("Content-Type", "application/json").end(JSON.stringify(req.url === "/graphql" ? { data: { repository: { id: "x" } } } : req.url!.includes("/labels") ? labels : []));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      // 本物の GitHub と Docker は使わない
      const path = projectConfig(p.home, "orders");
      const c = p.config(path);
      c.repo.apiBase = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const cli = join(p.root, "sandbox.mjs");
      writeFileSync(cli, `console.log("OK   偽の doctor");`);
      c.sandbox = { cli: [process.execPath, cli] };
      p.write(path, stringify(c));
      mkdirSync(c.runsRoot);
      const r = await p.snpaAsync(["start", "--all", "--check"], { GITHUB_TOKEN: "dummy-token" });
      assert.equal(r.code, 0, r.all);
      assert.match(r.out, /^== orders（octo\/demo）$/m);
      assert.match(r.out, /^OK {3}cloneUrl: /m);
      assert.match(r.out, /^OK {3}push: /m);
      assert.match(r.out, /^OK {3}proposer\.command: /m);
    } finally {
      server.close();
    }
  });
});
