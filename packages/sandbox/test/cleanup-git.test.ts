import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { describe, it } from "node:test";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const REAL_GIT = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
const MODULE = new URL("../src/work-tree.ts", import.meta.url).href;

describe("書きかけを退避する git", () => {
  it("終わらないまま CLI が終了したら、git も止める。clone を変え続けない", { timeout: 30_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), "cleanup-git-"));
    const dir = join(root, "work");
    mkdirSync(dir);
    const git = (...args: string[]) => execFileSync(REAL_GIT, ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir });
    git("init", "-q", "-b", "b");
    git("commit", "-q", "--allow-empty", "-m", "init");
    writeFileSync(join(dir, "new.txt"), "書きかけ");
    const [started, stopped, release] = ["started", "stopped", "release"].map((f) => join(root, f)) as [string, string, string];
    // stash だけは、止められるか release ができるまで終わらない偽の git
    writeFileSync(join(root, "git"), `#!/bin/sh
case " $* " in *" stash "*)
  trap ': > "${stopped}"; exit 1' TERM
  : > "${started}"
  while [ ! -e "${release}" ]; do sleep 0.05; done
  exit 0;;
esac
exec '${REAL_GIT}' "$@"
`);
    chmodSync(join(root, "git"), 0o755);
    const code = `
      import { existsSync } from "node:fs";
      import { WorkTree } from ${JSON.stringify(MODULE)};
      const tree = await WorkTree.open(${JSON.stringify(dir)}, { name: "t", email: "t@t" });
      tree.stashLeftovers("m").catch(() => {});
      setInterval(() => existsSync(${JSON.stringify(started)}) && process.exit(0), 20);
    `;
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code], {
      cwd: import.meta.dirname, stdio: "ignore", env: { ...process.env, PATH: `${root}${delimiter}${process.env.PATH}` },
    });
    try {
      assert.equal(await new Promise((done) => child.on("exit", done)), 0);
      for (let i = 0; i < 100 && !existsSync(stopped); i++) await sleep(50);
      assert.ok(existsSync(stopped), "git が動き続けている");
    } finally {
      writeFileSync(release, "");
    }
  });
});
