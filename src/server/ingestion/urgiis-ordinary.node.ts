import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { test } from "node:test";
import { getGlobalDispatcher, setGlobalDispatcher } from "undici-dispatcher";
import { guardCrawlDispatcher } from "./crawl-origin-guard";
import { z } from "zod";
import {
  captureUrgiisChunk,
  digestIis,
  UrgiisReceiptUnavailable,
} from "./urgiis-ordinary";
import { CrawlTraffic, crawlTraffic } from "./crawl-traffic";
import { observeCrawlHttp } from "./crawl-http-observer";

async function listen(server: Server, host = "127.0.0.1") {
  server.listen(0, host);
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return "http://" + host + ":" + address.port;
}

test("one physical IIS send per winning slot and only private reads on redelivery", async () => {
  const html = "<html><body>native loopback response</body></html>";
  const hash = digestIis(html);
  let sends = 0,
    workers = 0,
    reads = 0,
    saves = 0,
    finishes = 0;
  const yard = createServer((r, res) => {
    sends++;
    assert.equal(r.headers.cookie, "urg_hv=1");
    assert.equal(r.headers.authorization, undefined);
    res.writeHead(200, { "content-type": "text/html" }).end(html);
  });
  const ids = new Set<string>();
  let denyRead = false;
  let denyOwner = false;
  const dto = z.object({
    attemptId: z.string().uuid(),
    url: z.string(),
    stack: z.enum(["vercel", "cloudflare"]),
    localYards: z.array(z.string()),
  });
  const key = "test-loopback";
  const auth = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, "Bearer " + key);
    const bytes: Buffer[] = [];
    for await (const b of req) bytes.push(b);
    const body = Buffer.concat(bytes).toString();
    const path = req.url;
    if (path === "/v1/vercel/admit") {
      const a = z
        .object({
          id: z.string().uuid(),
          destination: z.object({ localYards: z.array(z.string()) }),
        })
        .parse(JSON.parse(body));
      assert.deepEqual(a.destination.localYards, ["chucks"]);
      const seen = ids.has(a.id);
      ids.add(a.id);
      res.end(
        JSON.stringify(
          seen ? { decision: "defer" } : { decision: "send", validForMs: 1000 },
        ),
      );
      return;
    }
    if (path === "/v1/vercel/finish") {
      finishes++;
      res.writeHead(204).end();
      return;
    }
    if (path?.endsWith("/document")) {
      assert.equal(req.headers["x-native-sha256"], hash);
      assert.equal(req.headers["x-native-yards"], "chucks");
      assert.equal(body, html);
      saves++;
      res.writeHead(204, { etag: '"' + hash + '"' }).end();
      return;
    }
    const a = dto.parse(JSON.parse(body));
    assert.deepEqual(a.localYards, ["chucks"]);
    if (path === "/v1/vercel/urgiis/ordinary") {
      assert.equal(a.stack, "cloudflare");
      assert.equal(req.headers["x-urgiis-session"], "urg_hv=1");
      if (denyOwner || ids.has(a.attemptId)) {
        res.writeHead(409).end();
        return;
      }
      ids.add(a.attemptId);
      workers++;
    } else {
      assert.equal(path, "/v1/vercel/urgiis/recover");
      reads++;
      if (denyRead || !ids.has(a.attemptId)) {
        res.writeHead(409).end();
        return;
      }
    }
    res
      .writeHead(200, {
        "x-urgiis-status": "200",
        "x-origin-content-type": "text/html",
        "x-urgiis-sha256": hash,
        "x-urgiis-attempt": a.attemptId,
      })
      .end(html);
  });
  const dispatcher = getGlobalDispatcher();
  try {
    const target = (await listen(yard, "127.0.0.2")) + "/parts/FORD";
    setGlobalDispatcher(
      guardCrawlDispatcher(dispatcher, (host) => host === "127.0.0.2"),
    );
    await assert.rejects(fetch(target));
    assert.equal(sends, 0);
    const budget = { origin: await listen(auth), key };
    const schedule = new Date().toISOString().slice(0, 10);
    const runId = crypto.randomUUID();
    observeCrawlHttp();
    const traffic = new CrawlTraffic();
    const get = async (
      sender: "vercel" | "cloudflare",
      cursor: string,
      day = schedule,
    ) => {
      const c = captureUrgiisChunk(
        { budget, runId, schedule: day, senders: { chucks: sender } },
        cursor,
      );
      const r = await crawlTraffic.run(traffic, () =>
        c.document(
          target,
          {
            redirect: "manual",
            headers: { cookie: "urg_hv=1" },
            signal: AbortSignal.timeout(5000),
          },
          "chucks",
        ),
      );
      assert.equal(await r.text(), html);
      return c.attempts;
    };
    const first = await get("vercel", "e1-1");
    assert.deepEqual(await get("vercel", "e1-1"), first);
    assert.equal(first[0]?.sha256, hash);
    const worker = await get("cloudflare", "e1-2");
    assert.deepEqual(await get("cloudflare", "e1-2"), worker);
    assert.notEqual(worker[0]?.attemptId, first[0]?.attemptId);
    denyRead = true;
    await assert.rejects(get("cloudflare", "e1-2"), UrgiisReceiptUnavailable);
    await assert.rejects(
      get("vercel", "e1-3", "2000-01-01"),
      UrgiisReceiptUnavailable,
    );
    denyRead = false;
    denyOwner = true;
    await assert.rejects(get("cloudflare", "e1-4"), UrgiisReceiptUnavailable);
    assert.deepEqual([sends, workers, reads, saves, finishes], [1, 1, 4, 1, 1]);
    assert.deepEqual(
      traffic.rows().map((r) => [r.yard, r.count]),
      [["chucks", 1]],
    );
  } finally {
    setGlobalDispatcher(dispatcher);
    for (const s of [auth, yard]) {
      s.closeAllConnections();
      s.close();
    }
  }
});
