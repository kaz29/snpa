import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, describe, it } from "node:test";
import { pathToFileURL } from "node:url";

// コンテナのテストのイメージに入る証明書は、期限が 2 日。Docker を使わずに、
// 偽の docker でビルドの内容を受け取り、日が変わったときにキャッシュのどの層が使い回されるかを確かめる

const root = mkdtempSync(join(tmpdir(), "image-cache-"));
after(() => rmSync(root, { recursive: true, force: true }));

/** build で受け取ったもの（引数、Dockerfile、COPY するファイル）を記録して失敗する。テストは 1 件も進まない */
const FAKE_DOCKER = `#!${process.execPath}
const { appendFileSync, readFileSync, readdirSync, statSync } = require("node:fs");
const { join } = require("node:path");
const args = process.argv.slice(2);
if (!args.includes("build")) process.exit(0);
const context = args.at(-1);
const option = args.findIndex((a) => a === "-f" || a === "--file");
const file = option >= 0 ? args[option + 1] : context === "-" ? "-" : join(context, "Dockerfile");
const dockerfile = readFileSync(file === "-" ? 0 : file, "utf8");
const files = {};
if (context !== "-") for (const name of readdirSync(context)) {
  const path = join(context, name);
  if (name !== "Dockerfile" && statSync(path).isFile()) files[name] = readFileSync(path, "utf8");
}
appendFileSync(process.env.FAKE_BUILD_LOG, JSON.stringify({ args, dockerfile, files }) + "\\n");
process.exit(1);
`;
writeFileSync(join(root, "docker"), FAKE_DOCKER);
chmodSync(join(root, "docker"), 0o755);

/** 子プロセスの現在時刻を FAKE_NOW にする */
const CLOCK = join(root, "clock.mjs");
writeFileSync(CLOCK, `const RealDate = Date;
const now = RealDate.parse(process.env.FAKE_NOW);
globalThis.Date = class extends RealDate {
  constructor(...args) { super(...(args.length ? args : [now])); }
  static now() { return now; }
};
`);

interface Build { args: string[]; dockerfile: string; files: Record<string, string> }
/** キャッシュの層。key が同じなら、前に作ったものが使い回される */
interface Layer { instruction: string; key: string }

let runs = 0;
/** その時刻にコンテナのテストを流したときの、イメージの層 */
function layersAt(file: string, now: string): Layer[] {
  const log = join(root, `build-${++runs}.jsonl`);
  const { CI: _ci, SNPA_TEST_NO_DOCKER: _no, NODE_TEST_CONTEXT: _context, ...env } = process.env;
  const r = spawnSync(process.execPath, ["--import", "tsx", "--import", pathToFileURL(CLOCK).href, join(import.meta.dirname, file)], {
    cwd: join(import.meta.dirname, ".."), encoding: "utf8", timeout: 60_000,
    env: { ...env, PATH: `${root}${delimiter}${env.PATH}`, TZ: "UTC", FAKE_NOW: now, FAKE_BUILD_LOG: log },
  });
  let recorded: string;
  try {
    recorded = readFileSync(log, "utf8");
  } catch {
    assert.fail(`${file} が docker build を呼んでいません\n${r.stdout}\n${r.stderr}`);
  }
  return layers(JSON.parse(recorded.split("\n")[0]!) as Build, now);
}

/** Docker のキャッシュの効き方をまねる。前の層、命令、RUN に渡る ARG の値、COPY する中身が同じなら、同じ層になる */
function layers({ args, dockerfile, files }: Build, now: string): Layer[] {
  const given = new Map<string, string>();
  args.forEach((a, i) => {
    const pair = a === "--build-arg" ? args[i + 1]! : a.startsWith("--build-arg=") ? a.slice("--build-arg=".length) : undefined;
    if (pair === undefined) return;
    const [name, ...value] = pair.split("=");
    given.set(name!, value.length ? value.join("=") : (process.env[name!] ?? ""));
  });
  // --no-cache なら、流すたびにすべての層を作り直す
  let previous = args.includes("--no-cache") ? `no-cache ${now} ${runs}` : "";
  const declared: Record<string, string> = {};
  const expand = (text: string) => text.replace(/\$\{?(\w+)\}?/g, (all, name: string) => declared[name] ?? all);
  const result: Layer[] = [];
  for (const line of dockerfile.replace(/^\s*#.*$/gm, "").replace(/\\\n/g, " ").split("\n")) {
    const instruction = line.trim();
    if (!instruction) continue;
    const arg = /^ARG\s+(\w+)(?:=(.*))?$/i.exec(instruction);
    if (arg) {
      declared[arg[1]!] = given.get(arg[1]!) ?? expand(arg[2] ?? "");
      continue;
    }
    const input = /^RUN\s/i.test(instruction)
      ? [instruction, declared]
      : [expand(instruction), /^(COPY|ADD)\s/i.test(instruction) ? files : null];
    previous = createHash("sha256").update(JSON.stringify([previous, input])).digest("hex");
    result.push({ instruction, key: previous });
  }
  return result;
}

function certificate(all: Layer[]): Layer {
  const found = all.filter((l) => l.instruction.includes("openssl req"));
  assert.equal(found.length, 1, "証明書を作る RUN は 1 つ");
  return found[0]!;
}

const FILES = ["composer-auth-container.test.ts", "registries-container.test.ts"];
const BUILT = "2027-01-02T09:00:00Z";

describe("コンテナのテストのイメージのキャッシュ", () => {
  for (const file of FILES) {
    it(`${file}: 2 日以上たってから流すと、キャッシュに残った証明書を使わずに作り直す`, () => {
      for (const [built, later] of [
        [BUILT, "2027-01-04T09:00:00Z"], // ちょうど期限が切れる
        ["2027-01-02T23:59:00Z", "2027-01-04T23:59:00Z"],
        [BUILT, "2027-02-02T09:00:00Z"], // 日にちが同じ、次の月
        [BUILT, "2028-01-02T09:00:00Z"], // 月日が同じ、次の年
      ] as const) {
        assert.notEqual(certificate(layersAt(file, later)).key, certificate(layersAt(file, built)).key, `${built} に作った証明書を、${later} にも使っています`);
      }
    });

    it(`${file}: 同じ日の 2 回目は、すべての層でキャッシュが効く`, () => {
      const first = layersAt(file, BUILT);
      certificate(first);
      assert.deepEqual(layersAt(file, "2027-01-02T15:30:45Z"), first);
    });
  }

  it("registries-container.test.ts: 日が変わっても、corepack と pnpm の取得はキャッシュが効く", () => {
    const downloads = (now: string) => layersAt("registries-container.test.ts", now).filter((l) => /corepack@|corepack pnpm@/.test(l.instruction));
    const first = downloads(BUILT);
    assert.ok(first.length >= 2, "corepack と pnpm を取得する層がある");
    assert.deepEqual(downloads("2027-01-05T09:00:00Z"), first);
  });
});
