/** 端末の Ctrl-C、端末を閉じたとき、停止の依頼で届くシグナル */
const TERMINAL_SIGNALS: readonly (NodeJS.Signals | null)[] = ["SIGHUP", "SIGINT", "SIGTERM"];

/** シグナルが届き続けても、いつかは諦める。端末を閉じたときに続けて落ちる回数より、十分に多くする */
const MAX_ATTEMPTS = 100;

/**
 * 端末のシグナルで落ちたコマンドをやり直す。別のプロセスグループで動かすコマンドでも、
 * グループが分かれる前に届いたシグナルでは落ちる。その場合、コマンドはまだ何もしていないので、やり直せる。
 * killedBy は、コマンドを落としたシグナルを返す。時間切れや中断で自分が止めたものには null を返すこと
 */
export async function retrySignaled<T>(run: () => Promise<T>, killedBy: (result: T) => NodeJS.Signals | null): Promise<T> {
  let result = await run();
  for (let i = 1; i < MAX_ATTEMPTS && TERMINAL_SIGNALS.includes(killedBy(result)); i++) result = await run();
  return result;
}
