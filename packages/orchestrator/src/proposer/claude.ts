import { claude } from "./claude-cli.js";

process.exitCode = await claude(process.argv.slice(2));
