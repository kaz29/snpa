import { shellQuote, t } from "@snpa/common";
import { defaultProjectsDir, readProjects, type ProjectRoots } from "@snpa/orchestrator/projects";
import { withSelf } from "@snpa/orchestrator/start";
import { findOverlaps } from "@snpa/sandbox";

/** `status` / `watch` / `reply` の `--all` の対象。`snpa start --all` と同じプロジェクトの runsRoot と、読めなかったものの注意書き */
export function projectRoots(self: string[]): ProjectRoots {
  return (projectsDir) => {
    // proposer は、表示には要らない
    const read = readProjects(projectsDir ?? defaultProjectsDir(), { transform: (raw) => withSelf(raw, self), requireProposer: false });
    if ("error" in read) return read;

    const roots: { name: string; dir: string }[] = [];
    const notes: string[] = [];
    const check = `snpa start --all --check${projectsDir === undefined ? "" : ` --projects-dir ${shellQuote(projectsDir)}`}`;
    for (const { name, config, errors } of read.entries) {
      if (config && !errors.length) roots.push({ name, dir: config.runsRoot });
      else notes.push(t(`⚠️ ${name}  設定を読めません（理由は ${check} で確認できます）`, `⚠️ ${name}  Cannot read the config (see the reason with ${check})`));
    }

    const overlaps = findOverlaps(roots);
    if (overlaps.length) {
      const lines = overlaps.map(([a, b]) => t(`  ${a.name}（${a.dir}）と ${b.name}（${b.dir}）`, `  ${a.name} (${a.dir}) and ${b.name} (${b.dir})`));
      return { error: t(`runsRoot が重なっています。プロジェクトごとに分けてください\n${lines.join("\n")}`, `runsRoot overlaps. Separate it for each project\n${lines.join("\n")}`) };
    }
    return { roots, notes };
  };
}
