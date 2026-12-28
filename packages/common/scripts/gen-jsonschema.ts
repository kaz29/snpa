import { mkdirSync, writeFileSync } from "node:fs";
import { jsonSchemas } from "./jsonschema.js";

mkdirSync("jsonschema", { recursive: true });
for (const [name, text] of Object.entries(jsonSchemas())) {
  writeFileSync(`jsonschema/${name}`, text);
  console.log("wrote", `jsonschema/${name}`);
}
