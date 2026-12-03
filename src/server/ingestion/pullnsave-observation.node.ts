import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { connect } from "node:net";
import { networkInterfaces } from "node:os";
import { test } from "node:test";
import { Effect } from "effect";
import { Agent, fetch as socketFetch } from "undici/index.js";
import { streamPullNSaveInventoryWithRequestGate } from "./pullnsave-connector";
import { PULLNSAVE_INVENTORY_PAGE_URL } from "./pullnsave-config";
import { capturePullNSaveChunk } from "./pullnsave-observation";
import { PULLNSAVE_SEARCH_URL } from "./pullnsave-receipt";
import type { fetchCrawlDocument } from "./crawl-traffic";

const yards = [1, 2, 3, 4, 5, 6, 7, 9];
const selector =
  '<select id="pns_yard">' +
  yards
    .map((yard) => `<option value="${yard}">Synthetic yard ${yard}</option>`)
    .join("") +
  '</select><script>var pns_inventory_sf_ajax = {"nonce":"synthetic"};</script>';
const inventory = Array.from({ length: 108 }, (_, i) => ({
  astStoreNumber: yards[i % yards.length],
  stockId: `FIXTURE-${i}`,
  vin: `MOCK${String(i).padStart(13, "0")}`,
  year: 2010,
  make: "Toyota",
  model: "Corolla",
}));

test("the ordinary Pull-N-Save connector sends each fixture request once with the same bytes", async () => {
  const interfaces = networkInterfaces();
  assert.deepEqual(
    Object.keys(interfaces),
    ["lo"],
    "Run this fixture in a loopback-only network namespace.",
  );
  assert.ok(interfaces.lo?.every((address) => address.internal));

  const list = Buffer.from(selector);
  const pages = [
    Buffer.from(JSON.stringify(inventory.slice(0, 100))),
    Buffer.from(JSON.stringify(inventory.slice(100))),
  ];
  const sends: [string | undefined, string | undefined, string][] = [];
  const server = createServer(async (req, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks).toString();
    sends.push([req.method, req.headers.host, body]);
    const row =
      req.url === "/inventory/"
        ? list
        : pages.find(
            (_, i) =>
              body === JSON.stringify({ pageNumber: i + 1, pageSize: 100 }),
          );
    if (!row) {
      response.writeHead(400).end();
      return;
    }
    response.writeHead(200, { "content-length": row.byteLength }).end(row);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(
    address && typeof address === "object" && address.address === "127.0.0.1",
  );
  const agent = new Agent({
    connect(_options, callback) {
      const socket = connect(address.port, "127.0.0.1");
      socket.once("connect", () => callback(null, socket));
    },
  });
  const loopback: typeof fetchCrawlDocument = async (url, init) => {
    assert.ok(
      url === PULLNSAVE_INVENTORY_PAGE_URL || url === PULLNSAVE_SEARCH_URL,
    );
    assert.ok(
      init.body === null ||
        init.body === undefined ||
        typeof init.body === "string",
    );
    const raw = await socketFetch(url, {
      dispatcher: agent,
      redirect: "error",
      method: init.method,
      body: init.body,
      signal: init.signal,
      headers: [...new Headers(init.headers)],
    });
    const response = new Response(await raw.arrayBuffer(), {
      status: raw.status,
      headers: [...raw.headers],
    });
    Object.defineProperty(response, "url", { value: raw.url });
    return response;
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async () => {
      throw new Error("Fixture escaped the injected loopback transport.");
    },
    { preconnect: originalFetch.preconnect },
  );
  try {
    const { value, receipt } = await capturePullNSaveChunk(
      1,
      () =>
        Effect.runPromise(
          streamPullNSaveInventoryWithRequestGate(
            { maxPages: 2, onBatch: () => Effect.void },
            (work) => work,
          ),
        ),
      loopback,
    );
    assert.deepEqual(sends, [
      ["GET", "www.pullnsave.com", ""],
      ["POST", "app.pullnsaveapp.com", '{"pageNumber":1,"pageSize":100}'],
      ["POST", "app.pullnsaveapp.com", '{"pageNumber":2,"pageSize":100}'],
    ]);
    assert.equal(value.status, "complete");
    assert.equal(value.count, 108);
    assert.ok(receipt);
    assert.equal(receipt.page, 1);
    assert.equal(receipt.responses.length, 3);
    assert.deepEqual(
      receipt.responses.map((row) => Buffer.from(row.body, "base64")),
      [list, ...pages],
    );
    assert.ok(
      receipt.responses.every(
        (row) =>
          row.sentAt <= row.receivedAt && row.receivedAt <= row.finishedAt,
      ),
    );
  } finally {
    globalThis.fetch = originalFetch;
    await agent.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
