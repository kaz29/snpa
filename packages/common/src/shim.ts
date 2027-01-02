import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { basename } from "node:path";
import { t } from "./lang.js";
import { shellQuote } from "./terminal.js";

/* Volta などの shim は、本物の node を子として起動する。shim に送った終了の合図は、本体に届かない */

/**
 * 親が shim かを、コマンドラインから見分ける。args は自分に渡された引数（process.argv.slice(2)）。
 * 親は `node <自分と同じスクリプト> <args>` か、`snpa <args>` のどちらか。
 */
export function isShim(parent: string, self: string, argv0: string, args: readonly string[]): boolean {
  const tail = args.map((a) => ` ${a}`).join("");
  if (!self.startsWith(`${argv0} `) || !self.endsWith(tail) || !parent.endsWith(tail)) return false;
  const script = self.slice(argv0.length, self.length - tail.length); // 先頭は空白
  const head = parent.slice(0, parent.length - tail.length);
  // パスは空白を含むことがある。空白の後にオプションや別のパスが続くものは、`sh -c …` などなので除く
  const is = (command: string, name: string) => basename(command) === name && !/\s[-./@]/.test(command);
  return is(head, "snpa") || (head.endsWith(script) && is(head.slice(0, -script.length), "node"));
}

const commandLine = (pid: number) => execFileSync("ps", ["-ww", "-o", "command=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

/** このプロセスが shim 経由で起動されたか。ps が使えないなど、見分けられないときは false（起動の妨げにしない） */
export function launchedByShim(): boolean {
  try {
    return isShim(commandLine(process.ppid), commandLine(process.pid), process.argv0, process.argv.slice(2));
  } catch {
    return false;
  }
}

/** shim 経由のときの注意。entry は、この CLI の入口 */
export const shimNote = (entry: string): string => {
  const command = `${shellQuote(process.execPath)} ${shellQuote(realpathSync(entry))} start [-f <path>]`;
  return t(
    `Volta などの shim を経由して起動しています。終了の合図（SIGTERM）が届かず、止めても本体が残ります。代わりに次のコマンドで起動してください: ${command}`,
    `Started through a shim such as Volta. The termination signal (SIGTERM) does not reach it, so the process itself survives a stop. Start it with this command instead: ${command}`,
  );
};
