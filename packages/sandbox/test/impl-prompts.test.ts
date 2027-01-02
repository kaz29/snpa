import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { implPrompt, type ImplPhase } from "../src/impl-prompts.js";

const PHASES: ImplPhase[] = ["test_impl", "prod_impl", "review"];
/** 「指示書と同じ言語」を指示している行のうち、words をすべて挙げているものがある */
const saysSameLanguage = (prompt: string, words: string[]) =>
  prompt.split("\n").some((line) => line.includes("指示書と同じ言語") && words.every((w) => line.includes(w)));

describe("実装のループの指示の言語", () => {
  for (const phase of PHASES) {
    const words = phase === "review" ? ["summary", "findings", "problem", "suggestion"] : ["summary"];
    for (const [name, custom] of [["標準のプロンプト", undefined], ["差し替えたプロンプト", "## 進め方\n独自の進め方"]] as const) {
      it(`${phase}（${name}）: ${words.join("、")} を指示書と同じ言語で書かせる`, () => {
        const prompt = implPrompt(phase, custom);
        assert.ok(saysSameLanguage(prompt, words), prompt);
        if (custom) assert.ok(prompt.endsWith(custom), "差し替えた進め方は、そのまま後ろに付く");
      });
    }

    it(`${phase}: 不明点（blockers）を指示書と同じ言語で書く指示は残る`, () => {
      assert.match(implPrompt(phase, "独自"), /指示書と同じ言語/);
      assert.match(implPrompt(phase, "独自"), /blockers には、人が決めないと/);
    });
  }
});
