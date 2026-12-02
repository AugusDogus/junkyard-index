import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { pullapartRequest } from "@junkyard-index/crawlers/pullapart-request";
import { Effect } from "effect";
import { admissionFor } from "./budget.ts";
import { readDocument } from "./document.ts";
import { decodeReceipt, failure, requestHash, type Stored } from "./receipt.ts";
import { receiveDocument, type Received } from "./transport.ts";

const day = "2026-12-01";
const id = "3c3733ba-22c7-4be7-9538-cee2473940a7";

const a = pullapartRequest.search(3, 4),
  b = pullapartRequest.search(3, 5);

const outcome = { kind: "response" as const, status: 200, challenge: false, retryAfter: null };
const received = { body: "[]", observation: { outcome, rejection: null } };

test("keys POSTs by publishing yard, method and exact JSON body; routes global discovery separately", () => {
  expect(a.url).toBe(b.url);
  expect(
    new Set([a, b, pullapartRequest.search(4, 4)].map((req) => requestHash(day, req))).size,
  ).toBe(3);

  for (const request of [pullapartRequest.locations(), pullapartRequest.geo("12345")])
    expect(admissionFor(id, request).destination).toEqual({
      kind: "discovery",
      method: "GET",
      url: new URL(request.url),
    });

  for (const request of [a, pullapartRequest.image({ locID: 3, ticketID: 1, lineID: 1 })])
    expect(admissionFor(id, request).destination).toEqual({
      kind: "inventory",
      localYard: "3",
      url: new URL(request.url),
    });
});

test("refuses changed request, raw body, byte length, charged ID or archive day", async () => {
  const bytes = Buffer.from(received.body);

  const metadata = JSON.stringify({
    id,
    request: a,
    requestHash: requestHash(day, a),
    bodyHash: createHash("sha256").update(bytes).digest("hex"),
    observation: received.observation,
  });

  expect((await Effect.runPromise(decodeReceipt(id, day, a, metadata, bytes, 2))).request).toEqual(
    a,
  );

  for (const effect of [
    decodeReceipt(id, day, b, metadata, bytes, 2),
    decodeReceipt(id, day, a, metadata, Buffer.from("{}"), 2),
    decodeReceipt(id, day, a, metadata, bytes, 3),
    decodeReceipt(crypto.randomUUID(), day, a, metadata, bytes, 2),
    decodeReceipt(id, "2026-12-02", a, metadata, bytes, 2),
  ])
    expect(await Effect.runPromise(Effect.isFailure(effect))).toBe(true);
});

test("retains HTTP Retry-After and rejects HTML and header challenges including on optional 404s", async () => {
  for (const [status, text, headers, rejection, challenged] of [
    [429, "", { "retry-after": "120" }, "status", false],
    [403, "", {}, "status", false],
    [200, "<title>Just a moment</title>", { "content-type": "text/html" }, "challenge", true],
    [404, "", { "cf-mitigated": "challenge" }, "challenge", true],
    [
      200,
      "[]",
      { "content-type": "application/json", "content-length": "99" },
      "invalid-body",
      false,
    ],
  ] as const) {
    const result = await receiveDocument(
      a,
      30,
      () => 1,
      async (_url, options) => {
        expect(options.method).toBe("POST");
        expect(options.redirect).toBe("manual");
        expect(options.body).toBe(a.body);

        return new Response(text, { status, headers });
      },
    );

    expect(result.observation).toEqual({
      rejection,
      outcome: {
        kind: "response",
        status,
        challenge: challenged,
        retryAfter: status === 429 ? "120" : null,
      },
    });
  }

  for (const [request, reason] of [
    [a, "status"],
    [pullapartRequest.detail({ locID: 3, ticketID: 1, lineID: 2 }), null],
  ] as const)
    expect(
      (
        await receiveDocument(
          request,
          30,
          () => 1,
          async () => new Response(null, { status: 404 }),
        )
      ).observation.rejection,
    ).toBe(reason);
});

test("a lost completion acknowledgement replays the immutable response and seals only a confirmed attempt", async () => {
  let stored: Stored | null = null;

  let closed = false,
    sends = 0,
    charges = 0,
    finishes = 0;

  const journal = {
    intent: () => Effect.succeed(id),
    prior: () => Effect.succeed(stored),
    save: (_: string, response: Received) =>
      Effect.sync(() => {
        stored = { ...response, request: a, seal: "fixture" };

        return stored;
      }),
    close: (_seal: string, create: boolean) =>
      create
        ? Effect.sync(() => {
            closed = true;
          })
        : closed
          ? Effect.void
          : Effect.fail(failure("unconfirmed")),
  };

  const port = {
    reserve: () =>
      Effect.sync(() => {
        charges++;

        return 1000;
      }),
    complete: () => (++finishes === 1 ? Effect.fail(failure("lost ack")) : Effect.succeed(true)),
    send: async () => {
      sends++;

      return new Response("[]", { headers: { "content-type": "application/json" } });
    },
    wall: () => Date.parse(day),
    mono: () => 15,
  };

  const read = (mode: "live" | "archive") => readDocument(journal, day, mode, a, port);
  expect(await Effect.runPromise(Effect.isFailure(read("archive")))).toBe(true);
  expect(await Effect.runPromise(Effect.isFailure(read("live")))).toBe(true);
  expect(await Effect.runPromise(Effect.isFailure(read("archive")))).toBe(true);
  const replayed = await Effect.runPromise(read("live"));
  expect(await Effect.runPromise(read("archive"))).toEqual(replayed);
  expect([charges, sends, finishes]).toEqual([1, 1, 2]);
});

test("an expired lease, incompatible request or lost charge never sends a second request", async () => {
  let sends = 0;

  const send = async () => {
    sends++;

    return new Response();
  };

  expect((await receiveDocument(a, 1, () => 1, send)).observation.rejection).toBe("expired");
  await expect(receiveDocument({ ...a, body: b.body ?? "" }, 30, () => 1, send)).rejects.toThrow(
    "Invalid",
  );

  const read = readDocument(
    {
      intent: () => Effect.succeed(id),
      prior: () => Effect.succeed(null),
      save: () => Effect.fail(failure("storage unavailable")),
      close: () => Effect.void,
    },
    day,
    "live",
    a,
    {
      mono: () => 1,
      wall: () => Date.parse(day),
      send,
      reserve: () => Effect.fail(failure("previously charged")),
      complete: () => Effect.succeed(false),
    },
  );

  expect(await Effect.runPromise(Effect.isFailure(read))).toBe(true);
  expect(sends).toBe(0);
});
