import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { startHelper } from "../src/helper-container.js";
import { failsWith, noDocker, sh } from "./container-helpers.js";

/** 設定の hang が true なら、設定を受け取ったところで止まる */
const SOURCE = `
  console.log("started");
  process.stdin.setEncoding("utf8").once("data", (text) => {
    console.log("configured");
    if (!JSON.parse(text).hang) console.log("ready 1");
  }).on("end", () => process.exit(0));
`;

describe("中継と出口のコンテナの起動（実際の Docker）", { skip: noDocker }, () => {
  const name = `snpa-test-helper-${process.pid}`;
  const label = `snpa-test-helper=${process.pid}`;
  const containers = () => sh("docker", ["ps", "-aq", "--filter", `label=${label}`]).split("\n").filter(Boolean);
  after(() => {
    for (const id of containers()) sh("docker", ["rm", "-f", id]);
    sh("docker", ["network", "rm", name]);
  });
  before(() => void sh("docker", ["network", "create", "--internal", "--label", label, name]));

  /** 最初の hangs 回の起動は、途中で止まる */
  async function start(hangs: number, readyTimeoutsMs: number[]) {
    const lines: string[] = [];
    let starts = 0;
    const stop = startHelper({
      name, network: name, labels: ["--label", label], what: "テスト用の", alias: "helper", source: SOURCE, readyTimeoutsMs,
      config: { get hang() { return starts++ < hangs; } },
      signal: new AbortController().signal, onLine: (l) => lines.push(l), onDown: () => {},
    });
    return { stop, lines, starts: () => starts };
  }

  it("起動の途中で止まったら、1 回だけ作り直して続ける。止まった場所をログに残す", async () => {
    const s = await start(1, [5_000, 30_000]);
    (await s.stop)();
    assert.equal(s.starts(), 2);
    assert.match(s.lines.join("\n"), /5 秒以内に起動しませんでした\nstarted\nconfigured\nコンテナの状態: .*"Status":"running"[^]*作り直します/);
    assert.equal(containers().length, 1, "止まったコンテナは残さない");
    sh("docker", ["rm", "-f", name]);
  });

  it("作り直しても止まったら、再試行できる失敗にして、止まった場所とコンテナの状態を書く", async () => {
    const s = await start(2, [5_000, 5_000]);
    await assert.rejects(s.stop, (e: Error & { retryable?: boolean }) =>
      failsWith("PROXY_FAILED")(e) && e.retryable === true && /started\nconfigured\nコンテナの状態: .*"Status":"running"/.test(e.message));
    assert.equal(s.starts(), 2);
  });
});
