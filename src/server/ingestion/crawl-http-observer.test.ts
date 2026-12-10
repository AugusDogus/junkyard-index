import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";

// Production fetch runs through Node's Undici. Bun's fetch uses another
// transport, so the fixture must run in a Node process.
test("counts wire requests and attributes pooled concurrent fetches to their source", () => {
  const script = `
    import { createServer } from "node:http";
    import assert from "node:assert/strict";
    import { CrawlTraffic, bristolRequestOrigin, crawlTraffic } from "./src/server/ingestion/crawl-traffic.ts";
    import { observeCrawlHttp } from "./src/server/ingestion/crawl-http-observer.ts";
    observeCrawlHttp();
    observeCrawlHttp();
    const received = [];
    let releaseBody;
    const server = createServer((req, res) => {
      received.push(req.url);
      if (req.url === "/slow") {
        res.writeHead(200);
        res.flushHeaders();
        releaseBody = () => res.end("complete");
        return;
      }
      if (req.url === "/truncated") {
        res.writeHead(200, {"content-length": 30});
        res.write("short");
        setTimeout(() => req.socket.destroy(), 10);
        return;
      }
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
      const timed = new CrawlTraffic();
      await crawlTraffic.run(timed, () => bristolRequestOrigin.run(origin, async () => {
        const response = await fetch(origin + "/slow");
        const headersSnapshot = timed.rows()[0];
        assert.equal(headersSnapshot.outcome.status, 200);
        assert.equal(headersSnapshot.timing[1], null);
        releaseBody();
        assert.equal(await response.text(), "complete");
        assert.equal(headersSnapshot.timing[1], null);
        await assert.rejects(visit("/truncated"));
        await assert.rejects(visit("/reset"));
        await visit("/redirect");
      }));
      await crawlTraffic.run(timed, () => bristolRequestOrigin.run("https://different.example", () => visit("/outside")));
      const physical = timed.rows().filter(row => row.timing);
      assert.equal(physical.length, 5);
      assert.deepEqual(physical.map(row => row.outcome.status), [200, 200, undefined, 302, 200]);
      for (const row of physical) {
        const [sent, finished] = row.timing;
        assert.equal(row.count, 1);
        assert.equal(row.yard, "bristol");
        assert.equal(row.utcDay, Math.floor(sent/86400000));
        assert.ok(Number.isSafeInteger(finished) && finished >= sent);
      }
      assert.equal(timed.rows().filter(row => !row.timing).length, 1);
      assert.equal(received.length, 12);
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

test("keeps concurrent yards separate and leaves a redirect to another origin unattributed", () => {
  const script = `
    import assert from "node:assert/strict";
    import { createServer } from "node:http";
    import { CrawlTraffic, crawlTraffic, fetchCrawlDocument } from "./src/server/ingestion/crawl-traffic.ts";
    import { observeCrawlHttp } from "./src/server/ingestion/crawl-http-observer.ts";
    observeCrawlHttp();
    const listen = async server => {
      await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
      return "http://127.0.0.1:" + server.address().port;
    };
    const external = createServer((_req, res) => { res.writeHead(204); res.end(); });
    const other = await listen(external);
    const provider = createServer((req, res) => {
      if (req.url === "/same") res.writeHead(302, {location: "/inventory"});
      else if (req.url === "/other") res.writeHead(307, {location: other + "/asset"});
      else if (req.url === "/busy") res.writeHead(429, {"cf-mitigated": "challenge"});
      else res.writeHead(200);
      res.end();
    });
    const origin = await listen(provider);
    const traffic = new CrawlTraffic();
    const visit = async (path, yard) => { const r = await fetchCrawlDocument(origin + path, {}, yard); await r.text(); };
    try {
      await crawlTraffic.run(traffic, async () => {
        await Promise.all([visit("/same", "west"), visit("/other", "east"), visit("/busy", "east")]);
        await visit("/retry", "east");
        await visit("/discovery", undefined);
      });
      const records = traffic.rows().map(row => [row.yard ?? null, row.outcome.status, row.count]);
      assert.deepEqual(records.sort(), [
        ["west",302,1], ["west",200,1], ["east",307,1], ["east",429,1],
        ["east",200,1], [null,204,1], [null,200,1]
      ].sort());
    } finally {
      for (const server of [provider, external]) {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
      }
    }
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

test("counts each Row52 socket send under its exact opted-in GET target", () => {
  const script = `
    import assert from "node:assert/strict";
    import { createHash } from "node:crypto";
    import { channel } from "node:diagnostics_channel";
    import { observeCrawlHttp } from "./src/server/ingestion/crawl-http-observer.ts";
    import { CrawlTraffic, crawlTraffic } from "./src/server/ingestion/crawl-traffic.ts";
    const origin = "https://api.row52.com";
    const path = "/odata/Vehicles?%24skip=0";
    const request = { method: "GET", origin, path };
    const digest = createHash("sha256").update(origin + path).digest("hex");
    const traffic = new CrawlTraffic();
    const created = channel("undici:request:create");
    const sent = channel("undici:client:sendHeaders");
    observeCrawlHttp();
    crawlTraffic.run(traffic, () => {
      delete process.env.ROW52_DISPATCH_TARGETS;
      created.publish({ request });
      sent.publish({ request });
      process.env.ROW52_DISPATCH_TARGETS = "true";
      sent.publish({ request });
      sent.publish({ request });
      for (const other of [
        { ...request, method: "POST" },
        { ...request, path: "/account/private" },
        { ...request, origin: "https://other.example.org" },
      ]) {
        created.publish({ request: other });
        sent.publish({ request: other });
      }
    });
    assert.deepEqual(traffic.rows().map(row => [row.row52TargetSha256 ?? null, row.count]), [
      [null, 3], [digest, 2], [null, 1],
    ]);
    assert.ok(!JSON.stringify(traffic.rows()).includes(path));
  `;
  const result = spawnSync(
    "node",
    ["--import", "tsx", "--input-type=module", "-e", script],
    { encoding: "utf8", timeout: 10_000 },
  );
  expect({ status: result.status, stderr: result.stderr }).toEqual({
    status: 0,
    stderr: "",
  });
});
