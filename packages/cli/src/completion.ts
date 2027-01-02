/**
 * シェルの補完。シェル側のスクリプトは薄くし、候補は Tab のたびに snpa __complete が作る。
 * snpa を更新しても、スクリプトを入れ直さずに済む。
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { t } from "@snpa/common";
import { openRunIds } from "@snpa/orchestrator/reply";
import { listStacks } from "@snpa/sandbox";

const USAGE = t(`usage: snpa completion <zsh|bash>
  補完のスクリプトを出力する。シェルの設定ファイルに、次の行を書いて使う
    eval "$(snpa completion zsh)"    ~/.zshrc の、compinit より後に書く
    eval "$(snpa completion bash)"   ~/.bashrc に書く`, `usage: snpa completion <zsh|bash>
  print the completion script. Add the following line to your shell config file
    eval "$(snpa completion zsh)"    in ~/.zshrc, after compinit
    eval "$(snpa completion bash)"   in ~/.bashrc`);

/** 値の種類。files と dirs はシェルに任せる。any は候補を出せない自由な値、flag は値を取らない */
type Kind = "files" | "dirs" | "stack" | "run" | "any" | "flag";
/** 選択肢（値と説明）か、値の種類 */
type Arg = Kind | Record<string, string>;
interface Command {
  about: string;
  args?: Arg[];
  options?: Record<string, [Kind, string]>;
}

const stacksDir: [Kind, string] = ["dirs", t("利用者のスタック定義の置き場", "directory of your stack definitions")];
const help: [Kind, string] = ["flag", t("使い方を表示する", "show usage")];

const COMMANDS: Record<string, Command> = {
  run: {
    about: t("指示書を実装し、Draft PR を作る", "implement the spec and create a draft PR"),
    options: {
      "--spec": ["files", t("指示書", "spec")],
      "--issue": ["any", t("本文を指示書にする issue の番号", "issue number whose body is the spec")],
      "--stack": ["stack", t("スタック", "stack")],
      "--max-loops": ["any", t("実装とレビューを繰り返す上限", "limit of implementation and review loops")],
      "--base": ["any", t("起点と、PR の宛先のブランチ", "base branch and PR target")],
      "--name": ["any", t("run の名前", "run name")],
      "--github": ["any", t("PR を作るリポジトリ（owner/repo）", "repository to create the PR in (owner/repo)")],
      "--github-api": ["any", t("GitHub Enterprise Server の API の URL", "API URL of GitHub Enterprise Server")],
      "--runs-root": ["dirs", t("clone と結果の置き場所", "where clones and results are kept")],
      "--stacks-dir": stacksDir,
      "--request": ["files", t("オーケストレーターからの依頼", "request from the orchestrator")],
    },
  },
  status: {
    about: t("run の状態を表示する", "show the state of runs"),
    args: ["dirs"],
    options: {
      "--follow": ["flag", t("出来事や一覧を表示し続ける", "keep printing events or the list")],
      "--all": ["flag", t("プロジェクトの run をまとめて一覧にする", "list the runs of all projects")],
      "--projects-dir": ["dirs", t("プロジェクトの置き場", "projects directory")],
    },
  },
  stacks: {
    about: t("スタック定義を調べる", "inspect stack definitions"),
    args: [{ list: t("一覧を表示する", "list them"), validate: t("検証する", "validate"), show: t("継承後の定義を表示する", "show the definition after inheritance") }, "stack"],
    options: { "--stacks-dir": stacksDir },
  },
  clean: { about: t("run のコンテナと専用 volume を消す", "remove the containers and volumes of a run"), options: { "--output-dir": ["dirs", t("run の出力先", "output directory of the run")] } },
  doctor: { about: t("Docker や認証などの前提を点検する", "check prerequisites such as Docker and credentials"), options: { "--stack": ["stack", t("スタック", "stack")], "--stacks-dir": stacksDir } },
  init: {
    about: t("start の設定を作る", "create the config for start"),
    options: {
      "--file": ["files", t("作る場所", "where to create it")],
      "--project": ["flag", t("start --all のプロジェクトとして作る", "create as a project of start --all")],
      "--projects-dir": ["dirs", t("プロジェクトの置き場", "projects directory")],
      "--stack": ["stack", t("defaultStack に書くスタック", "stack to write in defaultStack")],
    },
  },
  start: {
    about: t("常駐して、issue ごとに run を動かす", "stay running and drive a run for each issue"),
    args: ["files"],
    options: {
      "--check": ["flag", t("起動せずに前提を点検する", "check prerequisites without starting")],
      "--json": ["flag", t("端末でも JSON のログを出す", "print JSON logs even on a terminal")],
      "--file": ["files", t("設定", "config")],
      "--all": ["flag", t("プロジェクトをまとめて動かす", "run all projects together")],
      "--projects-dir": ["dirs", t("プロジェクトの置き場", "projects directory")],
      "--max-runs": ["any", t("同時に動かす run の合計の上限", "total limit of concurrent runs")],
    },
  },
  reply: {
    about: t("止まった run の質問を表示し、回答する", "show the questions of stopped runs and reply"),
    args: ["dirs", "run", { resume: t("再開する", "resume"), abort: t("中止する", "abort") }],
    options: {
      "--use-draft": ["flag", t("AI の回答案をそのまま使う", "use the draft answer of the AI as is")],
      "--answer": ["any", t("質問ごとの回答（<blockerId>=<回答>）", "answer per question (<blockerId>=<answer>)")],
      "--instructions": ["any", t("進め方の指示", "instructions on how to proceed")],
      "--by": ["any", t("回答者", "who replies")],
      "--all": ["flag", t("全プロジェクトの停止を表示する", "show the stops of all projects")],
      "--projects-dir": ["dirs", t("プロジェクトの置き場", "projects directory")],
      "--help": help,
    },
  },
  watch: {
    about: t("run の記録を見張る", "watch run records"),
    args: ["dirs"],
    options: {
      "--since": ["any", t("この時刻より後の出来事も知らせる", "also report events after this time")],
      "--all": ["flag", t("全プロジェクトをまとめて見張る", "watch all projects together")],
      "--projects-dir": ["dirs", t("プロジェクトの置き場", "projects directory")],
      "--help": help,
    },
  },
  skill: {
    about: t("Claude Code のスキルを書き出す", "write the Claude Code skill"),
    args: [{ install: t("/snpa-watch を書き出す", "write /snpa-watch") }],
    options: { "--user": ["flag", t("~/.claude の下に書き出す", "write it under ~/.claude")], "--force": ["flag", t("違う内容があれば上書きする", "overwrite different content")], "--help": help },
  },
  propose: {
    about: t("回答案を作る", "make draft answers"),
    args: [{ claude: "Claude" }],
    options: { "--check": ["flag", t("AI を呼ばずに、起動できるかを確かめる", "check that it can start without calling the AI")], "--model": ["any", t("モデルの名前", "model name")], "--timeout-ms": ["any", t("待つ上限（ミリ秒）", "time limit (milliseconds)")] },
  },
  completion: { about: t("シェルの補完のスクリプトを出力する", "print the shell completion script"), args: [{ zsh: "zsh", bash: "bash" }] },
};
const TOP: Command = {
  about: "",
  args: [Object.fromEntries(Object.entries(COMMANDS).map(([name, c]) => [name, c.about]))],
  options: { "--help": help, "--version": ["flag", t("版を表示する", "show the version")] },
};
const REPEATABLE = ["--answer"];

/** 値を取るオプション。同じ名前なら、どのコマンドでも値の有無は同じ */
const TAKES_VALUE = new Set(Object.values(COMMANDS).flatMap((c) => Object.entries(c.options ?? {}).flatMap(([name, [kind]]) => (kind === "flag" ? [] : [name]))));

const expandHome = (path: string) => (path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(1)) : path);

type Candidate = [value: string, about?: string];

/** words は、snpa より後ろの語。最後が、補完する語（空のこともある） */
function candidates(words: string[]): Candidate[] {
  const current = words.at(-1) ?? "";
  const positionals: string[] = [];
  const given = new Map<string, string>();
  let pending: string | undefined;
  for (const word of words.slice(0, -1)) {
    if (pending) {
      given.set(pending, word);
      pending = undefined;
    } else if (word.startsWith("--") || word === "-f") {
      const [name, value] = (word === "-f" ? ["--file"] : word.split(/=(.*)/s)) as [string, string?];
      given.set(name, value ?? "");
      if (value === undefined && TAKES_VALUE.has(name)) pending = name;
    } else positionals.push(word);
  }

  const [name, ...args] = positionals;
  const command = name === undefined ? TOP : Object.hasOwn(COMMANDS, name) ? COMMANDS[name]! : undefined;
  if (!command) return [];

  const values = (arg: Arg): Candidate[] => {
    if (typeof arg === "object") return Object.entries(arg);
    if (arg === "files" || arg === "dirs") return [[`:${arg}`]];
    if (arg === "run") return openRunIds(expandHome(args[0]!)).map((id) => [id, t("回答待ち", "awaiting reply")]);
    if (arg !== "stack") return [];
    const dir = given.get("--stacks-dir");
    return listStacks(dir && expandHome(dir)).map((s) => [s.name, t("スタック", "stack")]);
  };
  if (pending) return values(command.options?.[pending]?.[0] ?? "any");

  // stacks list は名前を取らない。start は、--file か --all があれば設定を位置引数で取らない
  const none = (name === "stacks" && args[0] === "list") || (name === "start" && (given.has("--file") || given.has("--all"))) || (["status", "watch", "reply"].includes(name ?? "") && given.has("--all"));
  // status は、<dir> をいくつでも取る
  const arg = none ? undefined : command.args?.[name === "status" ? 0 : args.length];
  if (arg && !current.startsWith("-")) return values(arg);
  // watch と reply の --all は <runsRoot> と、reply の --all は回答のオプションと一緒に使えない
  const perProject = name === "watch" || name === "reply";
  // --all は --file や status の <dir> と、start の --json は --check と、init の --project は --file と一緒に使えない
  const excluded = (option: string) =>
    (option === "--file" && name === "start" && given.has("--all")) ||
    (name === "init" && ((option === "--file" && (given.has("--project") || given.has("--projects-dir"))) || ((option === "--project" || option === "--projects-dir") && given.has("--file")))) ||
    (name === "start" && ((option === "--json" && given.has("--check")) || (option === "--check" && given.has("--json")))) || (option === "--all" && (given.has("--file") || (name === "status" && args.length > 0))) ||
    (perProject && args.length > 0 && (option === "--all" || option === "--projects-dir")) ||
    (name === "reply" && given.has("--all") && ["--use-draft", "--answer", "--instructions", "--by"].includes(option));
  return Object.entries(command.options ?? {}).flatMap(([option, [, about]]): Candidate[] =>
    (given.has(option) && !REPEATABLE.includes(option)) || excluded(option) ? [] : [[option, about]],
  );
}

/** 候補を「値<Tab>説明」で 1 行ずつ出す。打っている途中の行を乱さないよう、失敗しても何も言わない */
export function complete(words: string[]): number {
  try {
    for (const [value, about] of candidates(words)) {
      // スタック名はディレクトリ名なので、何でも入りうる。そのままコマンド行に入ると危ない文字を含むものは出さない
      if (/^:?[\w.-]+$/.test(value)) console.log(about ? `${value}\t${about}` : value);
    }
  } catch {
    // 場所を読めないなど。候補なしと同じ
  }
  return 0;
}

const SCRIPTS = new Map(Object.entries({
  zsh: `_snpa() {
  local -a lines
  lines=("\${(@f)$(command snpa __complete "\${(@Q)words[2,CURRENT]}" 2>/dev/null)}")
  case $lines[1] in
    '') return 1 ;;
    :files) _files ;;
    :dirs) _files -/ ;;
    *) lines=("\${(@)lines/$'\\t'/:}"); _describe -V snpa lines ;;
  esac
}
compdef _snpa snpa`,
  // macOS の bash 3.2 でも動く書き方にする。候補が無いときは、-o default でファイル名の補完になる
  bash: `_snpa() {
  local current="\${COMP_WORDS[COMP_CWORD]}" value about
  COMPREPLY=()
  while IFS=$'\\t' read -r value about; do
    case "$value" in
      :*) ;;
      "$current"*) COMPREPLY+=("$value") ;;
    esac
  done < <(command snpa __complete "\${COMP_WORDS[@]:1:COMP_CWORD}" 2>/dev/null)
}
complete -o default -F _snpa snpa`,
}));

/** 終了コードを返す */
export function completion(args: string[]): number {
  const script = args.length === 1 ? SCRIPTS.get(args[0]!) : undefined;
  console[script ? "log" : "error"](script ?? USAGE);
  return script ? 0 : 1;
}
