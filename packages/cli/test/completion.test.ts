import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";

/** SNPA_CLI で、配布物の入口に替えられる（pnpm test:package） */
const BIN = process.env.SNPA_CLI ?? resolve(import.meta.dirname, "../bin/snpa.mjs");
const tmp = () => mkdtempSync(join(tmpdir(), "snpa-completion-"));
/** 実際の ~/.snpa/stacks に左右されないようにする */
const home = tmp();
const bin = tmp();
writeFileSync(join(bin, "snpa"), `#!/bin/sh\nexec '${process.execPath}' '${BIN}' "$@"\n`, { mode: 0o755 });
const env = { ...process.env, HOME: home, ZDOTDIR: home, PATH: `${bin}:${process.env.PATH}` };

const run = (command: string, args: string[]) => {
  const r = spawnSync(command, args, { cwd: home, encoding: "utf8", env, timeout: 20_000 });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
const snpa = (...args: string[]) => run("snpa", args);
/** 最後の語の位置で補完したときの候補（説明は除く） */
const complete = (...words: string[]) => {
  const r = snpa("__complete", ...words);
  assert.deepEqual([r.code, r.err], [0, ""]);
  return r.out.split("\n").filter(Boolean).map((l) => l.split("\t")[0]!);
};

/** runsRoot に、回答待ちの run と、止まっていない run を 1 つずつ作る */
function runsRoot(root = join(tmp(), "runs")) {
  mkdirSync(join(root, "issue-12", "stops"), { recursive: true });
  writeFileSync(join(root, "issue-12", "stops", "001.json"), "{}");
  mkdirSync(join(root, "issue-13"));
  return root;
}

describe("補完の候補", () => {
  it("コマンドは、使い方に載っているものがすべて出る", () => {
    const { out } = snpa("--help");
    const documented = new Set([...out.matchAll(/^ {2}snpa ([a-z]+)/gm)].map((m) => m[1]!));
    assert.deepEqual(complete("").sort(), [...documented].sort());
    assert.deepEqual(complete("-"), ["--help", "--version"]);
  });

  it("propose の後は、claude だけが出る", () => {
    assert.deepEqual(complete("propose", ""), ["claude"]);
  });

  it("オプションは、使い方に載っているものと同じ", () => {
    const flags = (text: string) => new Set(text.match(/--[a-z][a-z-]*/g));
    const offered = new Set(["-", ...complete("")].flatMap((c) => (c === "-" ? complete("-") : complete(c, "-"))));
    const help = [["--help"], ["reply", "--help"], ["watch", "--help"], ["propose"]].map((a) => snpa(...a)).map((r) => r.out + r.err).join("\n");
    assert.deepEqual([...offered].sort(), [...flags(help)].sort());
  });

  it("status は --follow を補完でき、その後もディレクトリを補完する", () => {
    assert.deepEqual(complete("status", "-").sort(), ["--all", "--follow", "--projects-dir"]);
    assert.deepEqual(complete("status", "--follow", ""), [":dirs"]);
    assert.ok(!complete("status", "--follow", "-").includes("--follow"));
  });

  it("status の <dir> は何度も補完し、--all なら <dir> を補完しない", () => {
    assert.deepEqual(complete("status", "runs", ""), [":dirs"]);
    assert.deepEqual(complete("status", "--follow", "a", "b", ""), [":dirs"]);
    assert.deepEqual(complete("status", "--all", "--projects-dir", ""), [":dirs"]);
    assert.deepEqual(complete("status", "--all", "").filter((c) => !c.startsWith("-")), []);
    assert.ok(complete("status", "--all", "-").includes("--follow"));
  });

  it("watch はディレクトリと --since を、skill は install とそのオプションを補完する", () => {
    assert.deepEqual(complete("watch", ""), [":dirs"]);
    assert.ok(complete("watch", "-").includes("--since"));
    assert.deepEqual(complete("watch", "--since", ""), [], "時刻は候補を出せない");
    assert.deepEqual(complete("watch", "--since", "2026-01-01T00:00:00Z", ""), [":dirs"]);
    assert.deepEqual(complete("skill", ""), ["install"]);
    const options = complete("skill", "install", "-");
    assert.ok(options.includes("--user") && options.includes("--force"), options.join());
    assert.ok(!complete("skill", "install", "--user", "-").includes("--user"));
  });

  for (const command of ["watch", "reply"]) {
    it(`${command} の --all と --projects-dir を補完でき、--all なら runsRoot を補完しない`, () => {
      const options = complete(command, "-");
      assert.ok(options.includes("--all") && options.includes("--projects-dir"), options.join());
      assert.deepEqual(complete(command, "--all", "--projects-dir", ""), [":dirs"]);
      assert.deepEqual(complete(command, "--all", "").filter((c) => !c.startsWith("-")), []);
      assert.ok(!complete(command, "--all", "-").includes("--all"));
      assert.ok(!complete(command, "runs", "-").includes("--all"));
    });
  }

  it("指定済みのオプションは出さない。何度も書けるものは出す", () => {
    assert.ok(!complete("run", "--spec", "a.md", "-").includes("--spec"));
    assert.ok(complete("run", "--spec", "a.md", "").includes("--stack"));
    assert.ok(complete("reply", "runs", "issue-1", "resume", "--answer", "b1=x", "-").includes("--answer"));
  });

  it("スタック名は、同梱と利用者のものが出る", () => {
    const dir = tmp();
    mkdirSync(join(dir, "mine"));
    assert.ok(complete("run", "--stack", "").includes("node-pnpm"));
    for (const words of [["stacks", "show", "--stacks-dir", dir, ""], ["--stacks-dir", dir, "stacks", "show", ""], ["doctor", `--stacks-dir=${dir}`, "--stack", ""]]) {
      assert.ok(complete(...words).includes("mine"), words.join(" "));
    }
    assert.deepEqual(complete("stacks", ""), ["list", "validate", "show"]);
    assert.deepEqual(complete("stacks", "list", ""), ["--stacks-dir"]);
  });

  it("シェルが特別に扱う文字を含む名前は、候補にしない", () => {
    const dir = tmp();
    for (const name of ["$(touch x)", "a b", "a\tb", "ok"]) mkdirSync(join(dir, name));
    const names = complete("stacks", "show", "--stacks-dir", dir, "");
    assert.ok(names.includes("ok"));
    assert.ok(names.every((n) => /^[\w.-]+$/.test(n)), names.join());
  });

  it("reply は、回答を待っている run だけを出す。~ も読める", () => {
    const root = runsRoot();
    assert.deepEqual(complete("reply", root, ""), ["issue-12"]);
    assert.deepEqual(complete("reply", root, "issue-12", ""), ["resume", "abort"]);
    runsRoot(join(home, "runs"));
    assert.deepEqual(complete("reply", "~/runs", ""), ["issue-12"]);
  });

  it("init のオプションと値、start の -f を補完できる", () => {
    assert.ok(complete("").includes("init"));
    assert.deepEqual(complete("init", "-").filter((c) => c.startsWith("--")).sort(), ["--file", "--project", "--projects-dir", "--stack"]);
    assert.ok(complete("init", "--stack", "").includes("node-pnpm"));
    for (const words of [["init", "-f", ""], ["init", "--file", ""], ["start", "-f", ""], ["start", "--check", "-f", ""]]) {
      assert.deepEqual(complete(...words), [":files"], words.join(" "));
    }
    assert.deepEqual(complete("start", "-f", "c.yaml", "").filter((c) => !c.startsWith("-")), []);
  });

  it("init の --project は値を取らず、--file とは一緒に出さない", () => {
    assert.ok(complete("init", "--project", "-").includes("--projects-dir"));
    assert.ok(!complete("init", "--project", "-").includes("--file"));
    assert.ok(!complete("init", "-f", "c.yaml", "-").includes("--project"));
    assert.ok(complete("init", "--project", "--stack", "").includes("node-pnpm"));
    assert.deepEqual(complete("init", "--project", "--projects-dir", ""), [":dirs"]);
    assert.deepEqual(complete("init", "--project", "").filter((c) => !c.startsWith("-")), [], "名前は候補を出せない");
  });

  it("start の --all と、--projects-dir、--max-runs を補完できる", () => {
    const options = complete("start", "-");
    for (const option of ["--all", "--projects-dir", "--max-runs"]) assert.ok(options.includes(option), options.join());
    assert.deepEqual(complete("start", "--all", "--projects-dir", ""), [":dirs"]);
    assert.deepEqual(complete("start", "--all", "--max-runs", ""), [], "件数は候補を出せない");
    // --all は設定を取らない
    assert.deepEqual(complete("start", "--all", "").filter((c) => !c.startsWith("-")), []);
    assert.ok(!complete("start", "--all", "-").includes("--file"));
  });

  it("start の --json を補完でき、使い方にも載っている", () => {
    assert.ok(complete("start", "-").includes("--json"));
    assert.ok(!complete("start", "--json", "-").includes("--json"));
    assert.deepEqual(complete("start", "--json", ""), [":files"], "--json は値を取らない");
    assert.match(snpa("--help").out, /^ {2}snpa start .*\[--json\]/m);
  });

  it("ファイルとディレクトリは、シェルの補完に任せる", () => {
    for (const words of [["start", ""], ["start", "--check", ""], ["run", "--spec", ""]]) assert.deepEqual(complete(...words), [":files"], words.join(" "));
    for (const words of [["status", ""], ["reply", ""], ["clean", "--output-dir", ""]]) assert.deepEqual(complete(...words), [":dirs"], words.join(" "));
  });

  it("report は消したので、コマンドにも引数にも、知らないコマンドと同じものしか出ない", () => {
    assert.ok(!complete("").includes("report"));
    for (const words of [[""], ["-"], ["--json", ""]]) {
      assert.deepEqual(complete("report", ...words), complete("nope", ...words), words.join(" "));
    }
  });

  it("候補が無いときや、場所を読めないときは、何も出さない", () => {
    for (const words of [["nope", ""], ["run", "--base", ""], ["start", "c.json", ""], ["reply", "/nonexistent", ""], ["run", "--stacks-dir", "/nonexistent", "--stack", ""]]) {
      assert.deepEqual(complete(...words).filter((c) => !c.startsWith("--")), [], words.join(" "));
    }
  });
});

describe("snpa completion", () => {
  it("知らないシェルは、使い方を出して失敗", () => {
    for (const args of [[], ["fish"], ["zsh", "x"]]) {
      const r = snpa("completion", ...args);
      assert.equal(r.code, 1);
      assert.match(r.err, /snpa completion <zsh\|bash>/);
    }
  });

  it("bash: 読み込むと、途中まで打った語で絞り込める", () => {
    const script = `
      eval "$(snpa completion bash)"
      complete -p snpa
      COMP_WORDS=(snpa st); COMP_CWORD=1; _snpa; echo "\${COMPREPLY[*]}"
      COMP_WORDS=(snpa run --stack node-); COMP_CWORD=3; _snpa; echo "\${COMPREPLY[*]}"
      COMP_WORDS=(snpa start ""); COMP_CWORD=2; _snpa; echo "\${#COMPREPLY[@]}"`;
    const r = run("bash", ["--norc", "-c", script]);
    assert.equal(r.err, "");
    const [registered, commands, stacks, files] = r.out.split("\n");
    assert.match(registered!, /-o default .*-F _snpa snpa/);
    assert.deepEqual(commands!.split(" ").sort(), ["stacks", "start", "status"]);
    assert.match(stacks!, /\bnode-pnpm\b/);
    assert.equal(files, "0", "空なら、bash がファイル名を補完する");
  });

  const noZsh = spawnSync("zsh", ["-f", "-c", "zmodload zsh/zpty && zpty t true"]).status === 0 ? false : "zsh か疑似端末を使えません";
  it("zsh: 端末で Tab を押すと補完される", { skip: noZsh }, () => {
    const root = runsRoot();
    writeFileSync(join(home, "only-config.json"), "{}");
    const result = join(home, "result");
    // 本物の対話シェルを疑似端末で動かす。画面は読まず、Tab と同じ補完をした後の行を、シェル自身がファイルに書く
    writeFileSync(join(home, ".zshrc"), `
      autoload -Uz compinit; compinit -u -D
      eval "$(snpa completion zsh)"
      try() {
        for BUFFER in "snpa comp" "snpa reply ${root} " "snpa start only"; do
          CURSOR=$#BUFFER; zle complete-word; print -r -- "$BUFFER" >> ${result}
        done
        exit
      }
      zle -N zle-line-init try`);
    const r = run("zsh", ["-f", "-c", "zmodload zsh/zpty; zpty z zsh -d -i; while zpty -r z line; do print -r -- $line; done"]);
    const lines = existsSync(result) ? readFileSync(result, "utf8").split("\n").map((l) => l.trimEnd()).filter(Boolean) : [];
    assert.deepEqual(lines, ["snpa completion", `snpa reply ${root} issue-12`, "snpa start only-config.json"], r.out + r.err);
  });
});
