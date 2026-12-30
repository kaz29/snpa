import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { cacheVolume, mountArg, runKey } from "../src/container.js";
import { checkResolutions, readSpec, renameAnswered } from "../src/spec-analysis.js";
import { expandDepDirs, inspectClone, setupHash } from "../src/workspace.js";
import { clone, failsWith, sh, tmp } from "./container-helpers.js";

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
