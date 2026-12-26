import { mkdirSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { RunRequest, Status, RunEvent, OrchestratorEvent } from "../src/schema.js";
import { Receipt, Reply, Stop, StopClosed, StopDraft } from "../src/human-loop.js";

mkdirSync("jsonschema", { recursive: true });
const targets = {
  "request.schema.json": RunRequest,
  "status.schema.json": Status,
  "event.schema.json": RunEvent,
  "orchestrator-event.schema.json": OrchestratorEvent,
  "stop.schema.json": Stop,
  "stop-draft.schema.json": StopDraft,
  "stop-closed.schema.json": StopClosed,
  "reply.schema.json": Reply,
  "receipt.schema.json": Receipt,
};
for (const [name, schema] of Object.entries(targets)) {
  writeFileSync(`jsonschema/${name}`, JSON.stringify(z.toJSONSchema(schema), null, 2) + "\n");
  console.log("wrote", `jsonschema/${name}`);
}
