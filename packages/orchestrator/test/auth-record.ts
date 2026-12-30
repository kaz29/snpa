import { writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

/* 子プロセスに届いた認証情報を、SNPA_TEST_ENVLOG のディレクトリに 1 回 1 ファイルで残す（auth.e2e.test.ts） */

export function record(who: string, where: string): void {
  const dir = process.env.SNPA_TEST_ENVLOG;
  if (!dir) return;
  writeFileSync(join(dir, `${randomUUID()}.json`), JSON.stringify({ who, where, env: process.env }));
}
