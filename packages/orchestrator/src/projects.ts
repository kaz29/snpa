/*
 * `snpa start --all` のプロジェクトの置き場（<dir>/<名前>/config.yaml）の一覧、読み込み、検証（docs/orchestrator.md「複数のプロジェクト」）。
 * 誤りは 1 つずつ止めず、まとめて返す。
 */
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { canonical, shellQuote, t } from "@snpa/common";
import { printable } from "./default-config.js";
import { missingAuth, missingAuthMessage } from "./orchestrator/auth.js";
import { Config } from "./orchestrator/config.js";
import { normalizeBase } from "./orchestrator/runs-root.js";
import { listRunIds } from "./orchestrator/state.js";
import { REMOVED_COPILOT, usesRemovedCopilot } from "./proposer/removed.js";
import { readYaml } from "./yaml.js";

export const defaultProjectsDir = () => join(homedir(), ".snpa", "projects");

/** `watch --all` / `reply --all` が見る、プロジェクトごとの runsRoot と、読めなかったプロジェクトの注意書き */
export type ProjectRoots = (projectsDir: string | undefined) => { roots: { name: string; dir: string }[]; notes: string[] } | { error: string };

/**
 * `<runsRoot>` の代わりに、プロジェクトの置き場を渡していないか。run の無い置き場は、見張っても何も出ず、気づけないため。
 * run があれば runsRoot とみなす。利用者が隣に置いたものに config.yaml があっても、停止への回答を妨げないため。
 * run のディレクトリの直下に config.yaml は無いので、issue-<N> という名前のプロジェクトとは見分けられる。
 * 読めなければ false（もとの処理に任せる）
 */
export function isProjectsDir(dir: string): boolean {
  try {
    const hasConfig = (name: string) => existsSync(join(dir, name, "config.yaml"));
    if (listRunIds(dir).some((id) => !hasConfig(id))) return false;
    return readdirSync(dir).some((name) => !name.startsWith(".") && hasConfig(name));
  } catch {
    return false;
  }
}

/** 置き場を渡されたときの、直し方 */
export const projectsDirMessage = (command: "watch" | "reply", dir: string): string =>
  t(`runsRoot ではなく、プロジェクトの置き場です: ${dir}\n全プロジェクトをまとめて扱うには、snpa ${command} --all --projects-dir ${shellQuote(dir)} を使ってください`, `This is not a runsRoot but a projects directory: ${dir}\nTo handle all projects together, use snpa ${command} --all --projects-dir ${shellQuote(dir)}`);

export interface Project {
  /** 置き場のディレクトリ名 */
  name: string;
  config: Config;
}

export interface LoadOptions {
  /** 読んだ設定の、検証の前の変換 */
  transform?: (raw: unknown) => unknown;
  /** 常駐するなら必須。消した proposer のままでも誤りにする。`--check` では、どちらも点検の NG にする */
  requireProposer: boolean;
  /** 指定すれば、auth の環境変数が無いか空のものを誤りにする。`--check` と、認証情報を使わないコマンドでは指定しない */
  authEnv?: NodeJS.ProcessEnv;
}

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

interface Loaded {
  /** 解析できた設定。ほかの誤りがあっても、重複の検出に使う */
  config?: Config;
  errors: string[];
  /** 相対パスの runsRoot は、指す場所が決まらないので、重複を比べない */
  relativeRuns?: boolean;
}

/** 1 件の設定を読む */
function loadProject(dir: string, { transform = (raw) => raw, requireProposer, authEnv }: LoadOptions): Loaded {
  const path = join(dir, "config.yaml");
  let raw: unknown;
  try {
    raw = readYaml(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { errors: [t(`config.yaml がありません: ${path}`, `There is no config.yaml: ${path}`)] };
    return { errors: [t(`設定を読めません: ${path}: ${(e as Error).message.trim()}`, `Cannot read the config: ${path}: ${(e as Error).message.trim()}`)] };
  }
  let relativeRuns: string | undefined;
  if (isMap(raw)) {
    if (raw.runsRoot === undefined) raw = { ...raw, runsRoot: join(dir, "runs") };
    else if (typeof raw.runsRoot === "string" && !isAbsolute(raw.runsRoot)) {
      relativeRuns = t(`runsRoot が相対パスです: ${raw.runsRoot}\n起動した場所によって変わるので、絶対パスで書くか、行を消してください（<プロジェクト>/runs になります）: ${path}`, `runsRoot is a relative path: ${raw.runsRoot}\nIt changes depending on where you start, so write an absolute path or delete the line (it becomes <project>/runs): ${path}`);
    }
  }
  const parsed = Config.safeParse(transform(raw));
  const errors = relativeRuns ? [relativeRuns] : [];
  if (!parsed.success) errors.push(t(`設定が不正です: ${path}\n${z.prettifyError(parsed.error)}`, `Invalid config: ${path}\n${z.prettifyError(parsed.error)}`));
  else if (requireProposer && !parsed.data.proposer) errors.push(t(`proposer が未設定です（ブロッカー解消案を作るコマンド）: ${path}`, `proposer is not set (the command that drafts answers to questions): ${path}`));
  else if (requireProposer && usesRemovedCopilot(parsed.data.proposer!.command)) errors.push(`${REMOVED_COPILOT}: ${path}`);
  if (parsed.success && authEnv) {
    errors.push(...missingAuth(parsed.data.auth, authEnv).map((e) => `${missingAuthMessage(e)}: ${path}`));
  }
  return { config: parsed.data, errors, relativeRuns: relativeRuns !== undefined };
}

function groupBy(projects: Project[], key: (p: Project) => string): Project[][] {
  const groups = new Map<string, Project[]>();
  for (const p of projects) groups.set(key(p), [...(groups.get(key(p)) ?? []), p]);
  return [...groups.values()];
}

const namesOf = (projects: Project[]) => projects.map((p) => p.name).join(t("、", ", "));

/** 同じキーを持つプロジェクトがあれば、名前を並べて誤りにする */
function duplicates(projects: Project[], key: (p: Project) => string, message: (p: Project) => string): string[] {
  return groupBy(projects, key).filter((g) => g.length > 1).map((g) => `${namesOf(g)}: ${message(g[0]!)}`);
}

/** apiBase が 1 種類でなければ誤りにする。共通の GITHUB_TOKEN があるので、混ざると無関係のホストにも送ってしまう */
function mixedApiBases(projects: Project[]): string[] {
  const groups = groupBy(projects, (p) => normalizeBase(p.config.repo.apiBase));
  if (groups.length <= 1) return [];
  const lines = groups.map((g) => {
    const { protocol, host, pathname } = new URL(g[0]!.config.repo.apiBase); // URL に認証情報があっても出さない
    return `  ${protocol}//${host}${pathname.replace(/\/+$/, "")}: ${namesOf(g)}`;
  });
  return [
    t(`repo.apiBase が違うプロジェクトは、まとめて動かせません（共通の GITHUB_TOKEN を、別のホストにも送ってしまうため）\n${lines.join("\n")}\n`, `Projects with different repo.apiBase cannot run together (the shared GITHUB_TOKEN would also be sent to another host)\n${lines.join("\n")}\n`) +
      t("apiBase ごとに置き場を分け、それぞれの GITHUB_TOKEN で snpa start --all --projects-dir <dir> を起動してください", "Split the projects directory by apiBase, and start snpa start --all --projects-dir <dir> with the GITHUB_TOKEN for each"),
  ];
}

export type ProjectEntry = Loaded & { name: string };

/** 置き場の下のプロジェクトを、誤りを分けて読む。置き場を読めないか、1 つも無ければ error */
export function readProjects(projectsDir: string, opts: LoadOptions): { entries: ProjectEntry[] } | { error: string } {
  const fail = (message: string) => ({ error: printable(message) });
  let dir = resolve(projectsDir);
  let names: { name: string; link: boolean }[];
  try {
    dir = realpathSync(dir);
    names = readdirSync(dir, { withFileTypes: true })
      .filter((e) => !e.name.startsWith(".") && (e.isDirectory() || e.isSymbolicLink()))
      .map((e) => ({ name: e.name, link: e.isSymbolicLink() }))
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch (e) {
    return fail(t(`プロジェクトの置き場を読めません: ${dir}: ${(e as Error).message}`, `Cannot read the projects directory: ${dir}: ${(e as Error).message}`));
  }
  if (!names.length) return fail(t(`プロジェクトがありません。${join(dir, "<名前>", "config.yaml")} を作ってください`, `There are no projects. Create ${join(dir, "<name>", "config.yaml")}`));
  return {
    entries: names.map(({ name, link }) => ({
      name,
      ...(link
        ? { errors: [t(`プロジェクトがシンボリックリンクです。実体のディレクトリを置いてください: ${join(dir, name)}`, `The project is a symbolic link. Put a real directory there: ${join(dir, name)}`)] }
        : loadProject(join(dir, name), opts)),
    })),
  };
}

/** errors が空でなければ、1 つも起動してはいけない */
export function loadProjects(projectsDir: string, opts: LoadOptions): { projects: Project[]; errors: string[] } {
  const read = readProjects(projectsDir, opts);
  if ("error" in read) return { projects: [], errors: [read.error] };

  const projects: Project[] = [];
  const withRuns: Project[] = [];
  const errors: string[] = [];
  for (const { name, ...loaded } of read.entries) {
    if (loaded.errors.length) errors.push(`${name}: ${loaded.errors.join("\n")}`);
    if (!loaded.config) continue;
    const project = { name, config: loaded.config };
    projects.push(project);
    if (!loaded.relativeRuns) withRuns.push(project);
  }

  const repoOf = ({ config: { repo } }: Project) => `${normalizeBase(repo.apiBase)}/${repo.owner}/${repo.name}`.toLowerCase();
  errors.push(
    ...mixedApiBases(projects),
    ...duplicates(projects, repoOf, (p) => t(`同じリポジトリ ${p.config.repo.owner}/${p.config.repo.name} です。1 つのリポジトリは 1 つのプロジェクトにしてください`, `Same repository ${p.config.repo.owner}/${p.config.repo.name}. Use one project per repository`)),
    ...duplicates(withRuns, (p) => canonical(p.config.runsRoot), (p) => t(`runsRoot が重なっています: ${p.config.runsRoot}\nプロジェクトごとに分けてください`, `runsRoot overlaps: ${p.config.runsRoot}\nUse a separate one for each project`)),
  );
  return { projects, errors: errors.map(printable) };
}
