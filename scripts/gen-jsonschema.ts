import { mkdirSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { RunRequest, Status, RunEvent, OrchestratorEvent } from "../src/schema.js";

mkdirSync("jsonschema", { recursive: true });
const targets = { "request.schema.json": RunRequest, "status.schema.json": Status, "event.schema.json": RunEvent, "orchestrator-event.schema.json": OrchestratorEvent };
for (const [name, schema] of Object.entries(targets)) {
  writeFileSync(`jsonschema/${name}`, JSON.stringify(z.toJSONSchema(schema), null, 2) + "\n");
  console.log("wrote", `jsonschema/${name}`);
}
