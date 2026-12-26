import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  readReceipts, readReplies, readStops, writeClosed, writeDraft, writeReceipt, writeReply, writeStop,
} from "../src/index.js";

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`../fixtures/${name}.json`, import.meta.url), "utf8"));
const stop = fixture("stop");
const draft = fixture("stop-draft");
const closed = fixture("stop-closed");
const reply = fixture("reply");
const accepted = fixture("receipt.accepted");

const mkRun = () => mkdtempSync(join(tmpdir(), "human-loop-"));
const put = (dir: string, sub: string, name: string, data: unknown) => {
  mkdirSync(join(dir, sub), { recursive: true });
  writeFileSync(join(dir, sub, name), typeof data === "string" ? data : JSON.stringify(data));
};

describe("stops / replies / receipts の書き込み", () => {
  it("連番を採番し、読み戻せる（一時ファイルは残らない）", () => {
    const dir = mkRun();
    const s1 = writeStop(dir, stop);
    const s2 = writeStop(dir, stop);
    assert.deepEqual([s1.stopId, s2.stopId], ["001", "002"]);
    assert.notEqual(s1.uid, s2.uid);
    assert.equal(writeDraft(dir, draft), true);
    assert.equal(writeClosed(dir, closed), true);
    assert.equal(writeReply(dir, reply).replyId, "001");
    assert.equal(writeReply(dir, reply).replyId, "002");
    assert.equal(writeReceipt(dir, accepted), true);

    assert.deepEqual(readdirSync(join(dir, "stops")).sort(), ["001.closed.json", "001.draft.json", "001.json", "002.json"]);
    assert.deepEqual(readdirSync(join(dir, "replies")).sort(), ["001.json", "002.json"]);
    assert.deepEqual(readdirSync(join(dir, "receipts")), ["002.json"]);

    const [a, b] = readStops(dir);
    assert.deepEqual(a!.stop, { ok: true, value: s1 });
    assert.deepEqual(a!.draft, { ok: true, value: draft });
    assert.deepEqual(a!.closed, { ok: true, value: closed });
    assert.equal(b!.draft, null);
    assert.equal(b!.closed, null);
    assert.deepEqual(readReplies(dir)[0], { replyId: "001", reply: { ok: true, value: reply }, stopId: "001" });
    assert.deepEqual(readReceipts(dir), [{ replyId: "002", receipt: { ok: true, value: accepted } }]);
  });

  it("既にあるファイルは上書きしない", () => {
    const dir = mkRun();
    writeDraft(dir, draft);
    writeClosed(dir, closed);
    writeReceipt(dir, accepted);
    assert.equal(writeDraft(dir, { ...draft, proposals: [] }), false);
    assert.equal(writeClosed(dir, { ...closed, reason: "aborted" }), false);
    assert.equal(writeReceipt(dir, { ...accepted, result: "rejected", reason: "x" }), false);
    const [s] = readStops(dir);
    assert.deepEqual(s!.draft, { ok: true, value: draft });
    assert.deepEqual(s!.closed, { ok: true, value: closed });
    assert.deepEqual(readReceipts(dir)[0]!.receipt, { ok: true, value: accepted });
    assert.equal(readdirSync(join(dir, "stops")).length, 2, "失敗しても一時ファイルを残さない");
  });

  it("採番中に番号を先に取られたら、上書きせず次の番号で書く", () => {
    const dir = mkRun();
    // 採番（既存の番号の確認）の後、書き込みの直前に別の書き手が 001 を置いた状況。
    // writeStop は番号ごとに input を展開するので、最初の展開で割り込ませる
    let reads = 0;
    const input = {
      ...stop,
      get message() {
        if (reads++ === 0) put(dir, "stops", "001.json", "other");
        return "後から書いた停止";
      },
    };
    const written = writeStop(dir, input);
    assert.equal(written.stopId, "002");
    assert.equal(readFileSync(join(dir, "stops", "001.json"), "utf8"), "other");
    assert.deepEqual(readStops(dir)[1]!.stop, { ok: true, value: written });
    assert.deepEqual(readdirSync(join(dir, "stops")).sort(), ["001.json", "002.json"]);
  });

  it("不正なファイルや、回答案・解決の記録だけの番号も使用済みとして数える", () => {
    const dir = mkRun();
    put(dir, "stops", "004.json", "{ broken");
    put(dir, "stops", "006.closed.json", closed);
    assert.equal(writeStop(dir, stop).stopId, "007");
    put(dir, "replies", "002.json", "{ broken");
    assert.equal(writeReply(dir, reply).replyId, "003");
  });

  it("999 の次は 1000 で、数値の順に並ぶ", () => {
    const dir = mkRun();
    put(dir, "replies", "999.json", reply);
    assert.equal(writeReply(dir, reply).replyId, "1000");
    assert.equal(writeReply(dir, reply).replyId, "1001");
    assert.deepEqual(readReplies(dir).map((r) => r.replyId), ["999", "1000", "1001"]);
  });

  it("契約違反は書かない", () => {
    const dir = mkRun();
    assert.throws(() => writeStop(dir, { ...stop, blockers: [] }));
    assert.throws(() => writeReply(dir, { ...reply, repliedBy: "a b" }));
    assert.throws(() => writeReceipt(dir, { ...accepted, replyId: "../../x" }));
    assert.deepEqual([readStops(dir), readReplies(dir), readReceipts(dir)], [[], [], []]);
    assert.deepEqual(readdirSync(dir), []);
  });
});

describe("stops / replies / receipts の読み取り", () => {
  it("対象外の名前は無視する", () => {
    const dir = mkRun();
    for (const name of [".001.json.x.tmp", "1.json", "0001.json", "000.json", "001.json.bak", "001.other.json", "note.txt"]) {
      for (const sub of ["stops", "replies", "receipts"]) put(dir, sub, name, "{}");
    }
    put(dir, "replies", "001.draft.json", "{}");
    assert.deepEqual([readStops(dir), readReplies(dir), readReceipts(dir)], [[], [], []]);
  });

  it("不正なファイルがあっても、他のファイルは読める", () => {
    const dir = mkRun();
    put(dir, "stops", "001.json", "{ broken");
    put(dir, "stops", "002.json", { ...stop, stopId: "002", kind: "nope" });
    mkdirSync(join(dir, "stops", "003.json")); // 読み取り自体に失敗する
    put(dir, "stops", "004.json", { ...stop, stopId: "001" }); // ファイル名と不一致
    put(dir, "stops", "005.closed.json", { ...closed, stopId: "005" }); // 本体が無い
    put(dir, "stops", "006.json", { ...stop, stopId: "006" });
    put(dir, "stops", "006.draft.json", "{ broken");
    const all = readStops(dir);
    assert.deepEqual(all.map((s) => [s.stopId, s.stop.ok]), [["001", false], ["002", false], ["003", false], ["004", false], ["005", false], ["006", true]]);
    assert.match(all[3]!.stop.ok ? "" : all[3]!.stop.error, /ファイル名と一致しません/);
    assert.equal(all[4]!.closed?.ok, true);
    assert.equal(all[5]!.draft?.ok, false);

    put(dir, "receipts", "001.json", { ...accepted, replyId: "009" });
    put(dir, "receipts", "002.json", accepted);
    assert.deepEqual(readReceipts(dir).map((r) => r.receipt.ok), [false, true]);
  });

  it("closed.json は中身が壊れていても、解決済みと分かる", () => {
    const dir = mkRun();
    writeStop(dir, stop);
    put(dir, "stops", "001.closed.json", "");
    const [s] = readStops(dir);
    assert.notEqual(s!.closed, null);
    assert.equal(s!.closed!.ok, false);
  });

  it("不正な回答でも、読み取れれば stopId を返す", () => {
    const dir = mkRun();
    put(dir, "replies", "001.json", { ...reply, action: "nope" });
    put(dir, "replies", "002.json", { ...reply, stopId: 1 });
    put(dir, "replies", "003.json", "{ broken");
    put(dir, "replies", "004.json", "null");
    assert.deepEqual(readReplies(dir).map((r) => [r.replyId, r.reply.ok, r.stopId]), [
      ["001", false, "001"],
      ["002", false, null],
      ["003", false, null],
      ["004", false, null],
    ]);
  });
});
