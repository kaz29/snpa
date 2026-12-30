import assert from "node:assert/strict";
import { test } from "node:test";
import { Test } from "@nestjs/testing";
import { NotesModule, NotesService } from "../src/notes";

test("空の DB に書いて読める", async () => {
  const moduleRef = await Test.createTestingModule({ imports: [NotesModule] }).compile();
  try {
    const notes = moduleRef.get(NotesService);
    await notes.add("unit");
    assert.equal((await notes.list()).at(-1), "unit");
  } finally {
    await moduleRef.close();
  }
});
