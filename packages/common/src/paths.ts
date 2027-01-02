import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";

/** 同じ場所を指すかを比べるためのパス。まだ無い部分は、そのまま足す */
export function canonical(path: string): string {
  let base = path;
  const rest: string[] = [];
  while (!existsSync(base) && dirname(base) !== base) {
    rest.unshift(basename(base));
    base = dirname(base);
  }
  try {
    return join(realpathSync.native(base), ...rest);
  } catch {
    return join(base, ...rest);
  }
}
