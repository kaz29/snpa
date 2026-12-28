import { z } from "zod";
import { RunRequest, Status, RunEvent, OrchestratorEvent } from "../src/schema.js";
import { Receipt, Reply, Stop, StopClosed, StopDraft } from "../src/human-loop.js";

const targets = {
  "request.schema.json": RunRequest,
  "status.schema.json": Status,
  "event.schema.json": RunEvent,
  "orchestrator-event.schema.json": OrchestratorEvent,
  "stop.schema.json": Stop,
  "stop-draft.schema.json": StopDraft,
  "stop-closed.schema.json": StopClosed,
  "reply.schema.json": Reply,
  "receipt.schema.json": Receipt,
};

/**
 * 生成するファイルの名前と中身。ファイルへの書き出しと、生成し忘れのテストの両方で使う。
 * 読み書きする JSON の形は、既定値を埋める前のもの。既定（output）で作ると、省ける項目が必須になり、知らない項目も断ってしまう
 */
export const jsonSchemas = (): Record<string, string> =>
  Object.fromEntries(Object.entries(targets).map(([name, schema]) => [name, JSON.stringify(z.toJSONSchema(schema, { io: "input" }), null, 2) + "\n"]));
