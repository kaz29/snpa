/**
 * CLI の終了コード。state と 1:1 で対応させる。
 * 食い違った場合は status.json を正とする（終了コードはプロセス監視用の一次判定）。
 * lang.ts と schema.ts の両方が使うので、import の循環を避けて分けてある。
 */
export const EXIT_CODES = {
  succeeded: 0,
  failed_retryable: 10,
  loop_exceeded: 20,
  failed_fatal: 30,
  blocked: 40,
  cancelled: 130,
} as const;
