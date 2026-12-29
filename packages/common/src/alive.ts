import type { Status } from "./schema.js";

/** heartbeat（約 30 秒ごと）がこれより新しければ、実行中とみなす */
const ALIVE_MS = 2 * 60_000;

export const isAlive = (s: Status, now = Date.now()): boolean => s.state === "running" && now - Date.parse(s.heartbeatAt) < ALIVE_MS;
