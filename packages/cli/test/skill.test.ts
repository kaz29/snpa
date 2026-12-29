import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";

/** SNPA_CLI で、配布物の入口に替えられる */
const BIN = process.env.SNPA_CLI ?? resolve(import.meta.dirname, "../bin/snpa.mjs");
const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), "snpa-skill-")));
const SKILL = ".claude/skills/snpa-watch/SKILL.md";

/** 空の作業ディレクトリと HOME。実際の ~/.claude には触れない */
function place(bin = BIN) {
  const cwd = tmp();
  const home = tmp();
  const snpa = (...args: string[]) => {
    const r = spawnSync(process.execPath, [bin, ...args], { cwd, encoding: "utf8", env: { ...process.env, HOME: home }, timeout: 20_000 });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  return { cwd, home, snpa, local: join(cwd, SKILL), user: join(home, SKILL) };
}
const read = (path: string) => readFileSync(path, "utf8");
const write = (path: string, text: string) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
};

describe("snpa skill install", () => {
  it("今のディレクトリに SKILL.md を書き出し、書いた場所を表示する", () => {
    const p = place();
    const r = p.snpa("skill", "install");
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(read(p.local), /^---\nname: snpa-watch\n/);
    assert.ok(r.out.includes(join(".claude", "skills", "snpa-watch")), r.out);
    assert.ok(r.out.includes(p.cwd), r.out);
    assert.deepEqual(readdirSync(join(p.local, "..")), ["SKILL.md"]);
    assert.ok(!existsSync(p.user), "HOME には書かない");
  });

  it("--user は HOME の下に書き出し、今のディレクトリには書かない", () => {
    const p = place();
    const r = p.snpa("skill", "install", "--user");
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(read(p.user), /^---\nname: snpa-watch\n/);
    assert.ok(r.out.includes(p.home), r.out);
    assert.ok(!existsSync(join(p.cwd, ".claude")));
  });

  it("同じ内容があれば、何も書かずに成功する", () => {
    const p = place();
    assert.equal(p.snpa("skill", "install").code, 0);
    const old = new Date("2020-01-01T00:00:00Z");
    utimesSync(p.local, old, old);
    for (const args of [[], ["--force"]]) {
      const r = p.snpa("skill", "install", ...args);
      assert.equal(r.code, 0, r.out + r.err);
      assert.equal(statSync(p.local).mtimeMs, old.getTime(), args.join());
    }
  });

  for (const [name, args, pick] of [["今のディレクトリ", [], "local"], ["--user", ["--user"], "user"]] as const) {
    it(`${name}: 違う内容があれば書かずに止め、--force で上書きできることを伝える`, () => {
      const p = place();
      write(p[pick], "手で直した内容\n");
      const r = p.snpa("skill", "install", ...args);
      assert.notEqual(r.code, 0, r.out);
      assert.match(r.out + r.err, /--force/);
      assert.ok((r.out + r.err).includes(p[pick]), r.out + r.err);
      assert.equal(read(p[pick]), "手で直した内容\n");
    });

    it(`${name}: --force は違う内容を上書きし、ほかのファイルは残す`, () => {
      const fresh = place();
      assert.equal(fresh.snpa("skill", "install").code, 0);
      const p = place();
      write(p[pick], "古い版\n");
      const other = join(p[pick], "..", "memo.txt");
      writeFileSync(other, "残す");
      const r = p.snpa("skill", "install", ...args, "--force");
      assert.equal(r.code, 0, r.out + r.err);
      assert.equal(read(p[pick]), read(fresh.local));
      assert.equal(read(other), "残す");
      assert.ok(r.out.includes(p[pick].replace(/\/SKILL\.md$/, "")), r.out);
    });
  }

  it("引数の誤りは、使い方を出して失敗し、何も書かない", () => {
    const p = place();
    for (const args of [["skill"], ["skill", "remove"], ["skill", "install", "other"], ["skill", "install", "--usr"]]) {
      const r = p.snpa(...args);
      assert.notEqual(r.code, 0, args.join(" "));
      assert.match(r.err, /snpa skill install \[--user\] \[--force\]/, args.join(" "));
    }
    assert.ok(!existsSync(join(p.cwd, ".claude")));
    assert.ok(!existsSync(join(p.home, ".claude")));
  });
});

describe("配布物に入るスキル", { skip: process.env.SNPA_CLI ? "test/package で確かめる" : false }, () => {
  it("ビルドした snpa が書き出す SKILL.md は snpa を呼び、packages/ が残らない", () => {
    const cli = resolve(import.meta.dirname, "..");
    const build = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), "scripts/build.ts"], { cwd: cli, encoding: "utf8" });
    assert.equal(build.status, 0, build.stderr);
    const p = place(join(cli, "dist/snpa.mjs"));
    const r = p.snpa("skill", "install");
    assert.equal(r.code, 0, r.out + r.err);
    const text = read(p.local);
    assert.match(text, /^snpa watch '<runsRoot>' 2>&1$/m);
    assert.match(text, /^snpa reply '<runsRoot>'$/m);
    assert.match(text, /^snpa reply '<runsRoot>' issue-12 abort$/m);
    assert.doesNotMatch(text, /packages\/|watch\.mjs|このリポジトリの直下で動かす。/);
  });
});
