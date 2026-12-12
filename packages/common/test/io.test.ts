import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { JsonlEventWriter, OrchestratorEvent, RunEvent, parseEventsJsonl, readStatus, writeStatusAtomic } from "../src/index.js";

const status = JSON.parse(readFileSync(new URL("../fixtures/status.blocked.json", import.meta.url), "utf8"));

describe("status.json の I/O", () => {
  it("検証して原子的に書き、読み戻せる（tmpファイルは残らない）", () => {
    const dir = mkdtempSync(join(tmpdir(), "common-"));
    writeStatusAtomic(dir, status);
    assert.deepEqual(readdirSync(dir), ["status.json"]);
    assert.equal(readStatus(dir)?.state, "blocked");
  });
  it("契約違反は書かない / 壊れたファイルや無いファイルは null", () => {
    const dir = mkdtempSync(join(tmpdir(), "common-"));
    assert.throws(() => writeStatusAtomic(dir, { ...status, state: "nope" }));
    assert.equal(readStatus(dir), null);
  });
});

describe("JsonlEventWriter", () => {
  const mk = (path: string, schema: typeof RunEvent | typeof OrchestratorEvent) => new JsonlEventWriter({ path, runId: "r1", schema });

  it("seq が連番になり、再作成しても継続する", () => {
    const path = join(mkdtempSync(join(tmpdir(), "common-")), "events.jsonl");
    mk(path, RunEvent).emit({ type: "run_started", stack: "s", maxLoops: 3 });
    mk(path, RunEvent).emit({ type: "log", level: "info", message: "再開後" });
    const { events, errors } = parseEventsJsonl(readFileSync(path, "utf8"));
    assert.equal(errors.length, 0);
    assert.deepEqual(events.map((e) => e.seq), [0, 1]);
  });

  it("不正なイベントは書かれず、seq も進まない", () => {
    const path = join(mkdtempSync(join(tmpdir(), "common-")), "events.jsonl");
    const w = mk(path, RunEvent);
    assert.throws(() => w.emit({ type: "pr_created", url: "not a url", number: 1 }));
    w.emit({ type: "log", level: "info", message: "ok" });
    const { events } = parseEventsJsonl(readFileSync(path, "utf8"));
    assert.deepEqual(events.map((e) => e.seq), [0]);
  });
});
