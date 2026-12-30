import { parseArgs } from "node:util";
import { EXIT_CODES, shellQuote } from "@snpa/common";
import { defaultProjectsDir, readProjects } from "@snpa/orchestrator/projects";
import { withSelf } from "@snpa/orchestrator/start";
import { createRedactor, findOverlaps, listRuns, type RunsRoot } from "@snpa/sandbox";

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
    return fail(`--all は、<dir> やほかのオプションと一緒に使えません\n\n${usage}`);
  }
  if (values.help) {
    console.log(usage);
    return 0;
  }
  if (!values.all) return fail(`--projects-dir は、--all と一緒に指定してください\n\n${usage}`);

  const projectsDir = values["projects-dir"];
  // proposer は、表示には要らない
  const read = readProjects(projectsDir ?? defaultProjectsDir(), { transform: (raw) => withSelf(raw, self), requireProposer: false });
  if ("error" in read) return fail(read.error);

  const roots: RunsRoot[] = [];
  const notes: string[] = [];
  const check = `snpa start --all --check${projectsDir === undefined ? "" : ` --projects-dir ${shellQuote(projectsDir)}`}`;
  for (const { name, config, errors } of read.entries) {
    if (config && !errors.length) roots.push({ name, dir: config.runsRoot });
    else notes.push(`⚠️ ${name}  設定を読めません（理由は ${check} で確認できます）`);
  }

  const overlaps = findOverlaps(roots);
  if (overlaps.length) {
    const lines = overlaps.map(([a, b]) => `  ${a.name}（${a.dir}）と ${b.name}（${b.dir}）`);
    return fail(`runsRoot が重なっています。プロジェクトごとに分けてください\n${lines.join("\n")}`);
  }
  try {
    return await listRuns(roots, { redact, follow: values.follow ?? false, noteEmpty: false, notes });
  } catch (e) {
    return fail((e as Error).message);
  }
}
