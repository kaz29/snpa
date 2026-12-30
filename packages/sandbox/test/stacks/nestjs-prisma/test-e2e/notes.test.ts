import assert from "node:assert/strict";
import { test } from "node:test";
import { NestFactory } from "@nestjs/core";
import { NotesModule } from "../src/notes";

test("HTTP で書いて読める", async () => {
  const app = await NestFactory.create(NotesModule, { logger: false });
  try {
    await app.listen(0);
    const url = `http://localhost:${app.getHttpServer().address().port}/notes`;
    const post = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ body: "e2e" }) });
    assert.equal(post.status, 201);
    assert.ok(((await (await fetch(url)).json()) as string[]).includes("e2e"));
  } finally {
    await app.close();
  }
});
