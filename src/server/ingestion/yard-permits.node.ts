import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { test } from "node:test";
import { z } from "zod";
import { observeCrawlHttp } from "./crawl-http-observer";
import { CrawlTraffic, crawlTraffic } from "./crawl-traffic";
import { permittedYardGet } from "./permitted-yard-get";

async function listen(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return "http://127.0.0.1:" + address.port;
}

test("gates every physical GET and reports its terminal result separately from authority traffic", async () => {
  const received: string[] = [];
  const permits: string[] = [];
  const finishes: string[] = [];
  let mode = "send";
  let loseAck = false;
  const yard = createServer((request, response) => {
    received.push(request.url ?? "");
    assert.equal(request.headers.authorization, undefined);
    if (request.url === "/reset") {
      request.socket.destroy();
      return;
    }
    if (request.url === "/busy")
      response.writeHead(429, {
        "retry-after": "61",
        "cf-mitigated": "challenge",
      });
    if (request.url === "/redirect")
      response.writeHead(302, { location: "/other" });
    response.end("body");
  });
  const authority = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    assert.equal(request.headers.authorization, "Bearer loopback");
    if (request.url === "/v1/vercel/finish") {
      finishes.push(body);
      if (loseAck) {
        loseAck = false;
        request.socket.destroy();
        return;
      }
      response.writeHead(204);
      response.end();
      return;
    }
    assert.equal(request.url, "/v1/vercel/admit");
    permits.push(body);
    if (mode === "lost") {
      request.socket.destroy();
      return;
    }
    if (mode === "expired")
      await new Promise((resolve) => setTimeout(resolve, 25));
    response.end(
      JSON.stringify(
        mode === "defer"
          ? { decision: "defer" }
          : {
              decision: "send",
              validForMs:
                mode === "expired"
                  ? 1
                  : mode === "queued"
                    ? 50
                    : mode === "invalid"
                      ? 0
                      : 1000,
            },
      ),
    );
  });
  try {
    const origin = await listen(yard);
    const budget = { origin: await listen(authority), key: "loopback" };
    observeCrawlHttp();
    const traffic = new CrawlTraffic();
    const get = (path: string) =>
      crawlTraffic.run(traffic, () =>
        permittedYardGet(
          budget,
          {
            source: "alshned",
            yard: "bristol",
            url: origin + path,
            bristolOrigin: origin,
          },
          { "user-agent": "JunkyardIndex/1.0" },
          AbortSignal.timeout(3000),
          async (response) => {
            await response.body?.cancel();
            return response.status;
          },
        ),
      );
    for (mode of ["defer", "invalid", "lost", "expired"])
      await assert.rejects(get("/denied"));
    assert.deepEqual(received, []);
    assert.equal(finishes.length, 1);
    mode = "send";
    loseAck = true;
    assert.equal(await get("/busy"), 429);
    assert.equal(finishes[1], finishes[2]);
    assert.equal(await get("/redirect"), 302);
    await assert.rejects(get("/reset"));
    // Hold a genuinely admitted GET between Undici request creation and
    // socket dispatch. A timer checked only around fetch would send it.
    mode = "queued";
    const create = channel("undici:request:create");
    let held = 0;
    const delaySocket = (event: unknown) => {
      const parsed = z
        .object({ request: z.object({ path: z.literal("/queued") }) })
        .safeParse(event);
      if (parsed.success) {
        held++;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
      }
    };
    create.subscribe(delaySocket);
    try {
      await assert.rejects(get("/queued"));
    } finally {
      create.unsubscribe(delaySocket);
    }
    assert.equal(held, 1);
    assert.deepEqual(received, ["/busy", "/redirect", "/reset"]);
    const sent = permits.map((body) =>
      z
        .object({
          id: z.string().uuid(),
          destination: z.object({ localYard: z.literal("bristol") }),
        })
        .parse(JSON.parse(body)),
    );
    assert.equal(new Set(sent.map((p) => p.id)).size, sent.length);
    const results = finishes.map((body) =>
      z
        .object({
          id: z.string(),
          outcome: z.object({
            kind: z.string(),
            status: z.number().optional(),
            challenge: z.boolean().optional(),
            retryAfter: z.string().nullable().optional(),
          }),
        })
        .parse(JSON.parse(body)),
    );
    assert.deepEqual(
      results.map((r) => r.id),
      [
        sent[3]?.id,
        sent[4]?.id,
        sent[4]?.id,
        sent[5]?.id,
        sent[6]?.id,
        sent[7]?.id,
      ],
    );
    assert.deepEqual(results[1]?.outcome, {
      kind: "response",
      status: 429,
      challenge: true,
      retryAfter: "61",
    });
    assert.deepEqual(results[4]?.outcome, { kind: "unanswered" });
    assert.equal(
      traffic.rows().reduce((n, row) => n + row.count, 0),
      3,
    );
    assert.ok(traffic.rows().every((row) => row.yard === "bristol"));
    assert.equal(traffic.rows().length, received.length);
    assert.ok(
      traffic.rows().every((row) => "timing" in row && row.timing[1] !== null),
    );
  } finally {
    for (const server of [yard, authority]) {
      server.closeAllConnections();
      if (server.listening)
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
});

test("Bristol fallback sends only after admission for its new run and UTC day", async () => {
  let sends = 0;
  let admitted = false;
  const requests: { path: string; body: string }[] = [];
  const yard = createServer((_request, response) => {
    sends++;
    response.end("native body");
  });
  const authority = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({
      path: req.url ?? "",
      body: Buffer.concat(chunks).toString(),
    });
    if (req.url === "/v1/vercel/finish") res.writeHead(204).end();
    else if (req.url === "/v1/vercel/bristol/fallback-admit")
      res.end(
        JSON.stringify(
          admitted
            ? { decision: "send", validForMs: 1000 }
            : { decision: "defer" },
        ),
      );
    else res.writeHead(404).end();
  });
  try {
    const url = (await listen(yard)) + "/catalog";
    const budget = { origin: await listen(authority), key: "loopback" };
    const run = { runId: crypto.randomUUID(), day: "2026-11-30" };
    const get = () =>
      permittedYardGet(
        budget,
        { source: "alshned", yard: "bristol", url },
        {},
        new AbortController().signal,
        async (response) => {
          await response.body?.cancel();
          return response.status;
        },
        run,
      );
    await assert.rejects(get());
    assert.equal(sends, 0);
    admitted = true;
    assert.equal(await get(), 200);
    assert.equal(sends, 1);
    assert.deepEqual(
      requests.map((r) => r.path),
      [
        "/v1/vercel/bristol/fallback-admit",
        "/v1/vercel/bristol/fallback-admit",
        "/v1/vercel/finish",
      ],
    );
    const accepted = z
      .object({
        day: z.literal(run.day),
        runId: z.literal(run.runId),
        attempt: z.object({
          id: z.string().uuid(),
          destination: z.object({ url: z.literal(url) }),
        }),
      })
      .parse(JSON.parse(requests[1]?.body ?? ""));
    assert.equal(JSON.parse(requests[2]?.body ?? "").id, accepted.attempt.id);
  } finally {
    for (const server of [yard, authority]) {
      server.closeAllConnections();
      if (server.listening)
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
});
