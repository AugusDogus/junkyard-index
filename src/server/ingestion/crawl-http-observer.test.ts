import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";

// Production fetch runs through Node's Undici. Bun's fetch uses another
// transport, so the fixture must run in a Node process.
test("counts wire requests and attributes pooled concurrent fetches to their source", () => {
  const script = `
    import { createServer } from "node:http";
    import assert from "node:assert/strict";
    import { CrawlTraffic, crawlTraffic } from "./src/server/ingestion/crawl-traffic.ts";
    import { observeCrawlHttp } from "./src/server/ingestion/crawl-http-observer.ts";
    observeCrawlHttp();
    observeCrawlHttp();
    const received = [];
    const server = createServer((req, res) => {
      received.push(req.url);
      if (req.url === "/redirect") res.writeHead(302, {location: "/vehicle?token=private"});
      else if (req.url === "/busy") res.writeHead(429, {"cf-mitigated": "challenge"});
      else if (req.url === "/reset") { req.socket.destroy(); return; }
      else res.writeHead(200);
      res.end();
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const origin = "http://127.0.0.1:" + server.address().port;
    const first = new CrawlTraffic();
    const second = new CrawlTraffic();
    const visit = async path => { const response = await fetch(origin + path); await response.text(); };
    try {
      await Promise.all([
        crawlTraffic.run(first, () => visit("/redirect")),
        crawlTraffic.run(second, async () => { await visit("/busy"); await visit("/retry"); })
      ]);
      await crawlTraffic.run(first, () => assert.rejects(visit("/reset")));
      await visit("/outside-the-crawl");
      assert.equal(received.length, 6);
      const counts = traffic => traffic.rows().map(row => [row.outcome.kind, row.outcome.status, row.outcome.challenge, row.count]);
      assert.deepEqual(counts(first), [["response",302,false,1],["response",200,false,1],["unanswered",undefined,undefined,1]]);
      assert.deepEqual(counts(second), [["response",429,true,1],["response",200,false,1]]);
      for (const row of [...first.rows(), ...second.rows()]) {
        assert.equal(row.host, "127.0.0.1");
        assert.equal(row.transport, "http");
        assert.deepEqual(Object.keys(row).sort(), ["count","host","outcome","transport","utcDay"]);
      }
    } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  `;
  const result = spawnSync(
    "node",
    ["--import", "tsx", "--input-type=module", "-e", script],
    {
      encoding: "utf8",
      timeout: 10_000,
    },
  );
  expect({ status: result.status, stderr: result.stderr }).toEqual({
    status: 0,
    stderr: "",
  });
});
