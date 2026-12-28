import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import addFormats from "ajv-formats";
import { Ajv2020 } from "ajv/dist/2020.js";
import { jsonSchemas } from "../scripts/jsonschema.js";

const root = join(import.meta.dirname, "..");
const read = (...p: string[]) => readFileSync(join(root, ...p), "utf8");

describe("JSON Schema", () => {
  it("生成し直しても変わらない（変わるなら pnpm gen:jsonschema を実行する）", () => {
    const committed = Object.fromEntries(readdirSync(join(root, "jsonschema")).map((f) => [f, read("jsonschema", f)]));
    assert.deepEqual(committed, jsonSchemas());
  });

  const ajv = new Ajv2020({ allErrors: true });
  addFormats.default(ajv);
  const validator = (name: string) => ajv.compile(JSON.parse(read("jsonschema", `${name}.schema.json`)));

  /** フィクスチャの名前の先頭が、スキーマの名前になる（request.resume.json など）。イベントだけは 1 行 1 件で、複数形 */
  const schemaOf = (file: string) => (file.endsWith(".jsonl") ? file.replace(/s\.jsonl$/, "") : file.split(".")[0]!);
  const documents = (file: string): unknown[] =>
    file.endsWith(".jsonl") ? read("fixtures", file).split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [JSON.parse(read("fixtures", file))];

  for (const file of readdirSync(join(root, "fixtures"))) {
    it(`フィクスチャを受け付ける: ${file}`, () => {
      const validate = validator(schemaOf(file));
      for (const doc of documents(file)) assert.ok(validate(doc), JSON.stringify(validate.errors, null, 2));
    });
  }

  it("既定値のある項目と、知らない項目は、zod と同じく受け付ける", () => {
    const validate = validator("request");
    const { mode, loopStart, resolutions, ...rest } = documents("request.json")[0] as Record<string, unknown>;
    assert.ok(validate({ ...rest, future: 1 }), JSON.stringify(validate.errors));
  });

  it("必須の項目が無いものと、範囲の外の値は断る", () => {
    const validate = validator("request");
    const { runId, ...rest } = documents("request.json")[0] as Record<string, unknown>;
    assert.equal(validate(rest), false);
    assert.equal(validate({ runId, ...rest, maxLoops: 51 }), false);
  });
});
