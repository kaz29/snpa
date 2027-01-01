/**
 * シェルの補完。シェル側のスクリプトは薄くし、候補は Tab のたびに snpa __complete が作る。
 * snpa を更新しても、スクリプトを入れ直さずに済む。
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { openRunIds } from "@snpa/orchestrator/reply";
import { listStacks } from "@snpa/sandbox";

const USAGE = `usage: snpa completion <zsh|bash>
  補完のスクリプトを出力する。シェルの設定ファイルに、次の行を書いて使う
    eval "$(snpa completion zsh)"    ~/.zshrc の、compinit より後に書く
    eval "$(snpa completion bash)"   ~/.bashrc に書く`;

/** 値の種類。files と dirs はシェルに任せる。any は候補を出せない自由な値、flag は値を取らない */
type Kind = "files" | "dirs" | "stack" | "run" | "any" | "flag";
/** 選択肢（値と説明）か、値の種類 */
type Arg = Kind | Record<string, string>;
interface Command {
  about: string;
  args?: Arg[];
  options?: Record<string, [Kind, string]>;
}

const stacksDir: [Kind, string] = ["dirs", "利用者のスタック定義の置き場"];
const help: [Kind, string] = ["flag", "使い方を表示する"];

const COMMANDS: Record<string, Command> = {
  run: {
    about: "指示書を実装し、Draft PR を作る",
    options: {
      "--spec": ["files", "指示書"],
      "--issue": ["any", "本文を指示書にする issue の番号"],
      "--stack": ["stack", "スタック"],
      "--max-loops": ["any", "実装とレビューを繰り返す上限"],
      "--base": ["any", "起点と、PR の宛先のブランチ"],
      "--name": ["any", "run の名前"],
      "--github": ["any", "PR を作るリポジトリ（owner/repo）"],
      "--github-api": ["any", "GitHub Enterprise Server の API の URL"],
      "--runs-root": ["dirs", "clone と結果の置き場所"],
      "--stacks-dir": stacksDir,
      "--request": ["files", "オーケストレーターからの依頼"],
    },
  },
  status: {
    about: "run の状態を表示する",
    args: ["dirs"],
    options: {
      "--follow": ["flag", "出来事や一覧を表示し続ける"],
      "--all": ["flag", "プロジェクトの run をまとめて一覧にする"],
      "--projects-dir": ["dirs", "プロジェクトの置き場"],
    },
  },
  stacks: {
    about: "スタック定義を調べる",
    args: [{ list: "一覧を表示する", validate: "検証する", show: "継承後の定義を表示する" }, "stack"],
    options: { "--stacks-dir": stacksDir },
  },
  clean: { about: "run のコンテナと専用 volume を消す", options: { "--output-dir": ["dirs", "run の出力先"] } },
  doctor: { about: "Docker や認証などの前提を点検する", options: { "--stack": ["stack", "スタック"], "--stacks-dir": stacksDir } },
  init: {
    about: "start の設定を作る",
    options: {
      "--file": ["files", "作る場所"],
      "--project": ["flag", "start --all のプロジェクトとして作る"],
      "--projects-dir": ["dirs", "プロジェクトの置き場"],
      "--stack": ["stack", "defaultStack に書くスタック"],
    },
  },
  start: {
    about: "常駐して、issue ごとに run を動かす",
    args: ["files"],
    options: {
      "--check": ["flag", "起動せずに前提を点検する"],
      "--json": ["flag", "端末でも JSON のログを出す"],
      "--file": ["files", "設定"],
      "--all": ["flag", "プロジェクトをまとめて動かす"],
      "--projects-dir": ["dirs", "プロジェクトの置き場"],
      "--max-runs": ["any", "同時に動かす run の合計の上限"],
    },
  },
  reply: {
    about: "止まった run の質問を表示し、回答する",
    args: ["dirs", "run", { resume: "再開する", abort: "中止する" }],
    options: {
      "--use-draft": ["flag", "AI の回答案をそのまま使う"],
      "--answer": ["any", "質問ごとの回答（<blockerId>=<回答>）"],
      "--instructions": ["any", "進め方の指示"],
      "--by": ["any", "回答者"],
      "--all": ["flag", "全プロジェクトの停止を表示する"],
      "--projects-dir": ["dirs", "プロジェクトの置き場"],
      "--help": help,
    },
  },
  report: { about: "run の結果や時間などを数える", args: ["dirs"], options: { "--json": ["flag", "JSON で出力する"], "--help": help } },
  watch: {
    about: "run の記録を見張る",
    args: ["dirs"],
    options: {
      "--since": ["any", "この時刻より後の出来事も知らせる"],
      "--all": ["flag", "全プロジェクトをまとめて見張る"],
      "--projects-dir": ["dirs", "プロジェクトの置き場"],
      "--help": help,
    },
  },
  skill: {
    about: "Claude Code のスキルを書き出す",
    args: [{ install: "/snpa-watch を書き出す" }],
    options: { "--user": ["flag", "~/.claude の下に書き出す"], "--force": ["flag", "違う内容があれば上書きする"], "--help": help },
  },
  propose: {
    about: "回答案を作る",
    args: [{ claude: "Claude", copilot: "GitHub Copilot" }],
    options: { "--check": ["flag", "AI を呼ばずに、起動できるかを確かめる"], "--model": ["any", "モデルの名前"], "--timeout-ms": ["any", "待つ上限（ミリ秒）"] },
  },
  completion: { about: "シェルの補完のスクリプトを出力する", args: [{ zsh: "zsh", bash: "bash" }] },
};
const TOP: Command = {
  about: "",
  args: [Object.fromEntries(Object.entries(COMMANDS).map(([name, c]) => [name, c.about]))],
  options: { "--help": help, "--version": ["flag", "版を表示する"] },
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
    if (arg === "run") return openRunIds(expandHome(args[0]!)).map((id) => [id, "回答待ち"]);
    if (arg !== "stack") return [];
    const dir = given.get("--stacks-dir");
    return listStacks(dir && expandHome(dir)).map((s) => [s.name, "スタック"]);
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
