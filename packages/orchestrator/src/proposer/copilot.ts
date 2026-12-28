import { copilot } from "./copilot-cli.js";

process.exitCode = await copilot(process.argv.slice(2));
