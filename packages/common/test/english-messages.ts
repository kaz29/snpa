/** テスト用: common が作る利用者向けの文を、まとめて JSON で出す */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHECK_SNPA_VERSIONS, loadStatus, readStops, Receipt, Reply, RunRequest, SeqId, shimNote, Stop, StopClosed, unseenReason } from "../src/index.js";

const messages: Record<string, string> = {};
const issuesOf = (name: string, r: { success: boolean; error?: { issues: { message: string }[] } }) => {
  messages[name] = r.error?.issues.map((i) => i.message).join("\n") ?? "";
};
const thrown = (name: string, f: () => unknown) => {
  try {
    f();
  } catch (e) {
    messages[name] = (e as Error).message;
  }
};

const now = "2026-01-01T00:00:00Z";
const request = { schemaVersion: 1, runId: "a b", issue: { title: "t" }, specPath: "s", stack: "s", maxLoops: 1, outputDir: "o", workdir: "w", git: { branch: "b", baseSha: "x" } };
issuesOf("request", RunRequest.safeParse(request));
issuesOf("loopStart", RunRequest.safeParse({ ...request, runId: "a", loopStart: 2, git: { branch: "b", baseSha: "abcdef0" } }));
issuesOf("seqId", SeqId.safeParse("0"));
issuesOf("stop", Stop.safeParse({ schemaVersion: 1, stopId: "001", runId: "a", uid: "00000000-0000-4000-8000-000000000000", createdAt: now, kind: "blocked", message: "m", allowedActions: ["resume"], blockers: [] }));
issuesOf("closed", StopClosed.safeParse({ schemaVersion: 1, stopId: "001", closedAt: now, reason: "resumed" }));
issuesOf("reply", Reply.safeParse({ schemaVersion: 1, runId: "a", stopId: "001", createdAt: now, repliedBy: "a b", action: "abort" }));
issuesOf("receipt", Receipt.safeParse({ schemaVersion: 1, replyId: "001", processedAt: now, result: "rejected" }));

const root = mkdtempSync(join(tmpdir(), "snpa-en-common-"));
const status = (name: string, text: string | null) => {
  const dir = join(root, name);
  mkdirSync(dir);
  if (text === null) mkdirSync(join(dir, "status.json"));
  else writeFileSync(join(dir, "status.json"), text);
  thrown(name, () => loadStatus(dir));
};
status("notJson", "{");
status("badStatus", "[]");
status("unreadableStatus", null);
messages.checkVersions = CHECK_SNPA_VERSIONS;

const stops = join(root, "run", "stops");
mkdirSync(stops, { recursive: true });
writeFileSync(join(stops, "001.json"), "{");
writeFileSync(join(stops, "002.closed.json"), JSON.stringify({ schemaVersion: 1, stopId: "003", closedAt: now, reason: "issue_closed" }));
for (const s of readStops(join(root, "run"))) {
  if (!s.stop.ok) messages[`stop${s.stopId}`] = s.stop.error;
  if (s.closed && !s.closed.ok) messages[`closed${s.stopId}`] = s.closed.error;
}

messages.shim = shimNote(process.argv[1]!);
for (const why of ["code-tag", "reference", "no-html", "unbalanced", "hidden"] as const) {
  messages[why] = unseenReason({ lines: [3, 5], html: ["<a>"], definition: ["[a]:"], why } as unknown as Parameters<typeof unseenReason>[0]);
}
console.log(JSON.stringify(messages));
