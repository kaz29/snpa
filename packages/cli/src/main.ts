import { readFileSync } from "node:fs";
import { COMMANDS, main as sandbox, USAGE as SANDBOX_USAGE } from "@snpa/sandbox";

const USAGE = `${SANDBOX_USAGE}

オーケストレーター（GitHub Issues から run を動かす）:
  snpa init [-f <path>] [--stack <name>]  対象リポジトリの中で実行し、start の設定を作る
  snpa init --project [<name>] [--projects-dir <dir>] [--stack <name>]
                                      start --all のプロジェクトとして、~/.snpa/projects に設定を作る
  snpa start [--check] [--json] [-f <path>]
                                      常駐して、issue ごとに run を動かす。--check は、起動せずに前提を点検する
                                      設定は、指定が無ければリポジトリの .snpa/config.yaml。-f は --file と同じ
                                      ログは、端末なら見やすい表示、それ以外か --json を付けたときは JSON
  snpa start --all [--check] [--json] [--projects-dir <dir>] [--max-runs <n>]
                                      ~/.snpa/projects の各プロジェクトを、まとめて常駐させる。--max-runs は合計の上限（既定 3）
  snpa status --all [--follow] [--projects-dir <dir>]
                                      start --all と同じプロジェクトの run を、1 つの一覧にする
  snpa reply <runsRoot> [...]         止まった run の質問を表示し、回答する（詳しくは snpa reply --help）
  snpa reply --all [--projects-dir <dir>]
                                      start --all の全プロジェクトの、止まった run を表示する
  snpa report [--json] <runsRoot>     run の結果、時間、止まった理由などを数える。指示書や質問などの文章は出さない
  snpa watch <runsRoot> [--since <ISO 時刻>]
                                      run の記録を見張り、停止や完了を 1 行ずつ出す。読むだけで、何も書かない
  snpa watch --all [--projects-dir <dir>] [--since <ISO 時刻>]
                                      start --all の全プロジェクトを、まとめて見張る
  snpa propose <claude|copilot>       回答案を作る。設定の proposer.command に書く

  snpa skill install [--user] [--force]
                                      Claude Code のスキル /snpa-watch を書き出す。--user は ~/.claude の下に書く

  snpa completion <zsh|bash>          シェルの補完のスクリプトを出力する（使い方は snpa completion）

  snpa --version                      版を表示する`;

/**
 * sandbox の CLI とオーケストレーターを、1 つのコマンドに束ねる。終了コードを返す。
 * 両者は互いを知らず、オーケストレーターは sandbox を別プロセスとして起動する（docs/contract.md）。entry は、この snpa の入口の絶対パス
 */
export async function main(argv: string[], entry: string): Promise<number> {
  const [command, ...args] = argv;
  // --all の対象はオーケストレーターの設定で決まるので、sandbox には渡さない
  if (command === "status" && args.some((a) => a === "--all" || /^--projects-dir(=|$)/.test(a))) {
    return (await import("./status-all.js")).statusAll(args, { self: [process.execPath, entry], usage: USAGE });
  }
  const projects = async () => ({ projectRoots: (await import("./project-roots.js")).projectRoots([process.execPath, entry]) });
  switch (command) {
    case "init":
      return (await import("@snpa/orchestrator/init")).init(args);
    case "start":
      return (await import("@snpa/orchestrator/start")).start(args, { self: [process.execPath, entry] });
    case "reply":
      return (await import("@snpa/orchestrator/reply")).reply(args, await projects());
    case "report":
      return (await import("@snpa/orchestrator/report")).report(args);
    case "watch":
      return (await import("@snpa/orchestrator/watch")).watch(args, await projects());
    case "skill":
      return (await import("./skill.js")).skill(args);
    case "propose":
      return (await import("@snpa/orchestrator/propose")).propose(args);
    case "completion":
      return (await import("./completion.js")).completion(args);
    case "__complete": // 補完のスクリプトが呼ぶ
      return (await import("./completion.js")).complete(args);
    case "--version":
      console.log(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version);
      return 0;
    case "--help":
    case "-h":
      console.log(USAGE);
      return 0;
  }
  if (command?.startsWith("-") || COMMANDS.includes(command ?? "")) return sandbox(argv);
  console.error(USAGE);
  return 30; // sandbox の CLI の、使い方の誤りと同じ
}
