import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { connect } from "node:net";
import { test } from "node:test";
import {
  Agent,
  getGlobalDispatcher,
  setGlobalDispatcher,
} from "undici/index.js";
import { createHash, randomUUID } from "node:crypto";
import { row52Capture } from "./row52-capture";

test("the ordinary socket and native archive receive the same Row52 response once", async () => {
  const bytes = Buffer.from('\ufeff{"@odata.context":"é","value":[]}');
  const digest = createHash("sha256").update(bytes).digest("hex");
  const yardRequests: string[] = [];
  const writes: string[] = [];
  let refuse = false;
  const server = createServer(async (req, res) => {
    if (req.headers.host === "api.row52.com") {
      assert.equal(req.headers.authorization, undefined);
      yardRequests.push(req.url ?? "");
      res.writeHead(200, { "content-type": "application/json" }).end(bytes);
      return;
    }
    writes.push(req.url ?? "");
    assert.equal(req.headers.authorization, "Bearer fixture");
    assert.equal(req.headers["x-native-yards"], "13,2");
    assert.equal(req.headers["x-native-sha256"], digest);
    const body: Buffer[] = [];
    for await (const chunk of req) body.push(Buffer.from(chunk));
    assert.deepEqual(Buffer.concat(body), bytes);
    res.writeHead(refuse ? 503 : 204, { etag: '"' + digest + '"' }).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const prev = getGlobalDispatcher();
  const agent = new Agent({
    connect(_opts, cb) {
      const socket = connect(addr.port, "127.0.0.1");
      socket.once("connect", () => cb(null, socket));
    },
  });
  setGlobalDispatcher(agent);
  try {
    const url = "https://api.row52.com/odata/Vehicles";
    const capture = () =>
      row52Capture(
        {
          mode: "observed",
          budget: { origin: "http://127.0.0.1:" + addr.port, key: "fixture" },
        },
        { runId: randomUUID(), day: new Date().toISOString().slice(0, 10) },
        { source: "row52", skip: 0, afterLocationId: 0, locationIds: [] },
      );
    const successful = capture();
    const send = (c: ReturnType<typeof capture>) =>
      c.document([2, 13])(url, { signal: AbortSignal.timeout(5000) });
    assert.deepEqual(
      Buffer.from(await (await send(successful)).arrayBuffer()),
      bytes,
    );
    assert.equal(successful.checkpoint()?.[0]?.sha256, digest);
    refuse = true;
    const failed = capture();
    assert.deepEqual(
      Buffer.from(await (await send(failed)).arrayBuffer()),
      bytes,
    );
    assert.equal(failed.checkpoint(), null);
    assert.equal(writes.length, 2);
    assert.deepEqual(yardRequests, ["/odata/Vehicles", "/odata/Vehicles"]);
  } finally {
    setGlobalDispatcher(prev);
    await agent.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
