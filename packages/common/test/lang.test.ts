import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { detectLang } from "../src/lang.js";

const detected = (env: Record<string, string>) => detectLang(env);

describe("言語の決定", () => {
  it("どれも無ければ英語。空文字は未指定とみなす", () => {
    assert.equal(detected({}), "en");
    assert.equal(detected({ SNPA_LANG: "", LC_ALL: "", LC_MESSAGES: "", LANG: "" }), "en");
    assert.equal(detected({ SNPA_LANG: "", LANG: "ja_JP.UTF-8" }), "ja");
    assert.equal(detected({ LC_ALL: "", LC_MESSAGES: "", LANG: "ja_JP.UTF-8" }), "ja");
  });

  it("ja か、ja_ / ja- / ja. で始まれば日本語、それ以外（C を含む）は英語", () => {
    for (const LANG of ["ja", "ja_JP", "ja_JP.UTF-8", "ja-JP", "ja.UTF-8"]) assert.equal(detected({ LANG }), "ja", LANG);
    for (const LANG of ["C", "C.UTF-8", "POSIX", "en_US.UTF-8", "jav_ID.UTF-8", "japanese", "fr_FR.UTF-8"]) assert.equal(detected({ LANG }), "en", LANG);
  });

  it("LC_ALL → LC_MESSAGES → LANG の順で、最初の空でない値を見る", () => {
    assert.equal(detected({ LC_ALL: "C", LANG: "ja_JP.UTF-8" }), "en");
    assert.equal(detected({ LC_ALL: "ja_JP.UTF-8", LANG: "en_US.UTF-8" }), "ja");
    assert.equal(detected({ LC_ALL: "en_US.UTF-8", LC_MESSAGES: "ja_JP.UTF-8" }), "en");
    assert.equal(detected({ LC_MESSAGES: "ja_JP.UTF-8", LANG: "C" }), "ja");
    assert.equal(detected({ LC_MESSAGES: "C", LANG: "ja_JP.UTF-8" }), "en");
  });

  it("SNPA_LANG が、ロケールより優先する", () => {
    assert.equal(detected({ SNPA_LANG: "ja", LC_ALL: "C" }), "ja");
    assert.equal(detected({ SNPA_LANG: "en", LC_ALL: "ja_JP.UTF-8" }), "en");
  });

  it("SNPA_LANG が ja でも en でもなければ、理由と直し方を両方の言語で示して失敗する", () => {
    for (const SNPA_LANG of ["fr", "JA", "ja_JP.UTF-8", " "]) {
      assert.throws(() => detected({ SNPA_LANG, LANG: "ja_JP.UTF-8" }), (e: Error) => {
        assert.match(e.message, /SNPA_LANG/);
        assert.ok(e.message.includes(SNPA_LANG), e.message);
        assert.match(e.message, /[ぁ-ん]/, "日本語");
        assert.match(e.message, /\b(must|set|unset|use|either|or|invalid|unsupported)\b/i, "英語");
        return true;
      });
    }
  });
});

/** 言語はプロセスごとに決まるので、別のプロセスで確かめる */
function inProcess(env: Record<string, string>, code: string): string {
  const lang = new URL("../src/index.ts", import.meta.url).href;
  return execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `const { t } = await import(${JSON.stringify(lang)});\n${code}`], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env: { PATH: process.env.PATH, ...env },
    encoding: "utf8",
  }).trim();
}

describe("t()", () => {
  const print = `console.log(t("日本語", "English"));`;

  it("プロセスの環境変数で決まった言語の文を返す", () => {
    assert.equal(inProcess({ LANG: "ja_JP.UTF-8" }, print), "日本語");
    assert.equal(inProcess({ LANG: "C" }, print), "English");
    assert.equal(inProcess({}, print), "English");
    assert.equal(inProcess({ SNPA_LANG: "ja", LANG: "C" }, print), "日本語");
  });

  it("言語は 1 回だけ決め、後で環境変数を変えても変わらない", () => {
    const code = `${print}\nprocess.env.SNPA_LANG = "ja"; process.env.LC_ALL = "ja_JP.UTF-8";\n${print}`;
    assert.equal(inProcess({ SNPA_LANG: "en" }, code), "English\nEnglish");
  });
});
