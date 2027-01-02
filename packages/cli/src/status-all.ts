import { parseArgs } from "node:util";
import { EXIT_CODES, t } from "@snpa/common";
import { createRedactor, listRuns } from "@snpa/sandbox";
import { projectRoots } from "./project-roots.js";

/** `snpa status --all`: `snpa start --all` と同じプロジェクトの run を、1 つの一覧にする。終了コードを返す */
export async function statusAll(args: string[], { self, usage }: { self: string[]; usage: string }): Promise<number> {
  const redact = createRedactor();
  const fail = (message: string) => {
    console.error(redact(message));
    return EXIT_CODES.failed_fatal;
  };

  let values: { all?: boolean; follow?: boolean; help?: boolean; "projects-dir"?: string };
  try {
    ({ values } = parseArgs({
      args,
      options: { all: { type: "boolean" }, follow: { type: "boolean" }, help: { type: "boolean", short: "h" }, "projects-dir": { type: "string" } },
    }));
  } catch {
    return fail(t(`--all は、<dir> やほかのオプションと一緒に使えません\n\n${usage}`, `--all cannot be used with <dir> or other options\n\n${usage}`));
  }
  if (values.help) {
    console.log(usage);
    return 0;
  }
  if (!values.all) return fail(t(`--projects-dir は、--all と一緒に指定してください\n\n${usage}`, `--projects-dir must be used with --all\n\n${usage}`));

  const read = projectRoots(self)(values["projects-dir"]);
  if ("error" in read) return fail(read.error);
  const { roots, notes } = read;
  try {
    return await listRuns(roots, { redact, follow: values.follow ?? false, noteEmpty: false, notes });
  } catch (e) {
    return fail((e as Error).message);
  }
}
