import { expect, spyOn, test } from "bun:test";
import { Effect } from "effect";
import {
  readLonestarimportsPage,
  lonestarimportsAllowedUrl,
} from "./lonestarimports-client";
import { LonestarimportsCursor } from "./lonestarimports-cursor";
import { streamLonestarimportsInventoryWithRequestGate } from "./lonestarimports-connector";
import { lonestarimportsNative } from "./lonestarimports-test-fixtures";
import { PausedChunkWait } from "./paused-chunk-wait";
import {
  ProviderChunkClock,
  ProviderRefusedDeferred,
} from "./provider-chunk-clock";
import { ProviderFailure } from "./provider-failure";
import type { ProviderRequestGate } from "./provider-http-client";
import {
  deferralForBodyStall,
  deferralForRefusal,
  deferralForTimeout,
  SHARED_REFUSALS,
} from "./provider-refusal-test-support";

const identityGate: ProviderRequestGate = (request) => request;
const bodies = [
  ...lonestarimportsNative.openingDocuments,
  ...lonestarimportsNative.openingPages,
  ...lonestarimportsNative.closingPages,
  ...[...lonestarimportsNative.closingDocuments].reverse(),
];
test("all actual bodies replay through bounded production HTTP and durable eight-GET checkpoints", async () => {
  let reads = 0,
    gates = 0,
    batches = 0,
    chunks = 0,
    maxWireBytes = 0;
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (
        input: Parameters<typeof fetch>[0],
        init?: Parameters<typeof fetch>[1],
      ) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        expect(lonestarimportsAllowedUrl(url)).toBe(true);
        expect(init?.method).toBe("GET");
        expect(init?.redirect).toBe("manual");
        const raw = bodies[reads++];
        if (!raw) throw new Error("Unexpected physical request");
        return new Response(raw, {
          headers: {
            "content-type": new URL(url).pathname.startsWith("/api/")
              ? "application/json"
              : "text/html",
            "content-length": String(Buffer.byteLength(raw)),
          },
        });
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
  const gate: ProviderRequestGate = (request) =>
    Effect.suspend(() => {
      gates++;
      return request;
    });
  try {
    let cursor = LonestarimportsCursor.initial(null);
    while (cursor.phase !== "complete") {
      const result = await Effect.runPromise(
        streamLonestarimportsInventoryWithRequestGate(
          {
            previousAcceptedCount: null,
            startCursor: cursor,
            onBatch: (items) =>
              Effect.sync(() => {
                batches++;
                expect(items).toHaveLength(2531);
              }),
          },
          gate,
        ),
      );
      chunks++;
      expect(result.pagesProcessed).toBe(8);
      const wire = LonestarimportsCursor.serialize(result.cursor, null);
      maxWireBytes = Math.max(maxWireBytes, Buffer.byteLength(wire));
      cursor = LonestarimportsCursor.fromWire(wire, null);
      if (result.status === "complete")
        expect(result.accounting).toEqual({
          recordsProcessed: 2560,
          recordsRejected: 9,
          recordsExcluded: 20,
          duplicateVehicles: 0,
        });
      else expect(result.count).toBe(0);
    }
    expect([reads, gates, batches, chunks]).toEqual([264, 264, 1, 33]);
    expect(maxWireBytes).toBeLessThan(16 * 1024 * 1024);
    console.log(
      JSON.stringify({
        lonestarimportsActualReplay: {
          reads,
          gates,
          batches,
          chunks,
          maxWireBytes,
        },
      }),
    );
  } finally {
    fetchSpy.mockRestore();
  }
}, 30_000);
test("foreign hosts, guessed controls and alias routes cannot dispatch", async () => {
  const fetchSpy = spyOn(globalThis, "fetch");
  try {
    for (const url of [
      "https://lonestarimport.com/api/new-arrivals?page=1",
      "https://www.lonestarimport.com/api/new-arrivals?page=0",
      "https://www.lonestarimport.com/api/new-arrivals?page=501",
      "https://www.lonestarimport.com/api/new-arrivals?page=1&limit=1000",
      "https://www.lonestarimport.com/api/new-arrivals?page=1#x",
      "https://example.com/",
      "https://www.lonestarimport.com/admin",
    ])
      expect(
        (
          await Effect.runPromiseExit(
            readLonestarimportsPage(url, identityGate),
          )
        )._tag,
      ).toBe("Failure");
    expect(fetchSpy).not.toHaveBeenCalled();
  } finally {
    fetchSpy.mockRestore();
  }
});
test("denial, redirect, partial HTTP and media-type drift fail once without retry", async () => {
  for (const response of [
    new Response("denied", { status: 403 }),
    new Response("", {
      status: 302,
      headers: { location: "https://example.com" },
    }),
    new Response("{}", {
      status: 206,
      headers: {
        "content-type": "application/json",
        "content-range": "bytes 0-1/10",
      },
    }),
    new Response("{}", { headers: { "content-type": "text/html" } }),
  ]) {
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(response);
    try {
      expect(
        (
          await Effect.runPromiseExit(
            readLonestarimportsPage(
              "https://www.lonestarimport.com/api/new-arrivals?page=1",
              identityGate,
            ),
          )
        )._tag,
      ).toBe("Failure");
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      fetchSpy.mockRestore();
    }
  }
});
test("the custom gate includes the entire response-body lifetime", async () => {
  let deliver: (() => void) | undefined,
    gateDone = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      deliver = () => {
        controller.enqueue(new TextEncoder().encode("{}"));
        controller.close();
      };
    },
  });
  const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(stream, { headers: { "content-type": "application/json" } }),
  );
  const gate: ProviderRequestGate = (request) =>
    request.pipe(
      Effect.ensuring(
        Effect.sync(() => {
          gateDone = true;
        }),
      ),
    );
  try {
    const pending = Effect.runPromise(
      readLonestarimportsPage(
        "https://www.lonestarimport.com/api/new-arrivals?page=1",
        gate,
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(gateDone).toBe(false);
    if (!deliver) throw new Error("Response stream was not initialized");
    deliver();
    expect(await pending).toBe("{}");
    expect(gateDone).toBe(true);
  } finally {
    fetchSpy.mockRestore();
  }
});

// Dec 4: page 49 answered HTTP 500 at 07:10 UTC and the step failed after two
// retries seconds apart, rejecting the run; a retry at 09:27 was accepted.
// HTTP 429 and 5xx now defer through the shared provider client instead.
test.each(SHARED_REFUSALS)(
  "Lonestar Imports $label defers through the shared refusal path",
  async (refusal) => {
    const { deferral, requests, released } = await deferralForRefusal(
      readLonestarimportsPage(
        "https://www.lonestarimport.com/api/new-arrivals?page=49",
        identityGate,
      ),
      refusal,
    );
    expect(deferral).toBeInstanceOf(ProviderRefusedDeferred);
    if (!(deferral instanceof ProviderRefusedDeferred)) return;
    expect(deferral.failure).toBeInstanceOf(ProviderFailure);
    expect(deferral.failure.fault).toEqual(refusal.fault);
    expect(ProviderChunkClock.cooldownOf(deferral)).toEqual({
      delayMs: 5 * 60_000,
      doubling: true,
      limitMs: 60 * 60_000,
      retryAfterMs: refusal.fault.retryAfterMs ?? 0,
    });
    expect(requests).toBe(1);
    expect(released).toBe(true);
  },
);
const DEFAULT_TIMEOUT_COOLDOWN = {
  delayMs: 5 * 60_000,
  doubling: true,
  limitMs: 60 * 60_000,
  retryAfterMs: 0,
};
test("a Lonestar Imports page that does not answer in 20 s defers through the shared timeout path", async () => {
  const { deferral, requests, aborted } = await deferralForTimeout(
    readLonestarimportsPage(
      "https://www.lonestarimport.com/api/new-arrivals?page=49",
      identityGate,
    ),
    20_000,
  );
  expect(deferral).toBeInstanceOf(ProviderRefusedDeferred);
  expect(deferral?.message).toContain("timed out");
  expect(deferral && ProviderChunkClock.cooldownOf(deferral)).toEqual(
    DEFAULT_TIMEOUT_COOLDOWN,
  );
  expect(requests).toBe(1);
  expect(aborted).toBe(true);
});
// The fetch's own timer also aborts the body, so a page whose body stalls past
// 20 s defers like a header timeout instead of failing the step.
test("a Lonestar Imports page whose body stalls past 20 s defers through the shared timeout path", async () => {
  const { deferral, error } = await deferralForBodyStall(
    readLonestarimportsPage(
      "https://www.lonestarimport.com/api/new-arrivals?page=49",
      identityGate,
    ),
    "application/json",
  );
  expect(error).toBeInstanceOf(ProviderRefusedDeferred);
  expect(deferral?.message).toContain("within 20 s (timed out)");
  expect(deferral && ProviderChunkClock.cooldownOf(deferral)).toEqual(
    DEFAULT_TIMEOUT_COOLDOWN,
  );
});

test("an HTTP 500 page keeps the chunk's validated pages and the next chunk resumes on HTTP 200", async () => {
  let served = 0;
  const statuses: number[] = [];
  const refuse = new Set([0, 3]);
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: Parameters<typeof fetch>[0]) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (refuse.delete(statuses.length)) {
          statuses.push(500);
          return new Response("Internal Server Error", { status: 500 });
        }
        statuses.push(200);
        const raw = bodies[served++];
        if (!raw) throw new Error("Unexpected physical request");
        return new Response(raw, {
          headers: {
            "content-type": new URL(url).pathname.startsWith("/api/")
              ? "application/json"
              : "text/html",
          },
        });
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
  const chunk = (startCursor: LonestarimportsCursor) =>
    PausedChunkWait.around(() =>
      Effect.runPromise(
        PausedChunkWait.bind(
          streamLonestarimportsInventoryWithRequestGate(
            {
              previousAcceptedCount: null,
              startCursor,
              onBatch: () => Effect.void,
            },
            identityGate,
          ),
        ),
      ),
    );
  try {
    // A refusal before any page validates defers the whole chunk.
    const initial = LonestarimportsCursor.initial(null);
    const first = await chunk(initial).then(
      () => null,
      (cause: unknown) => cause,
    );
    expect(ProviderChunkClock.deferralOf(first)).toBeInstanceOf(
      ProviderRefusedDeferred,
    );
    // After validated pages, it returns their checkpoint and its wait.
    const second = await chunk(initial);
    expect(second.result.status).toBe("paused");
    expect(second.result.pagesProcessed).toBe(2);
    expect(second.wait?.message).toContain("HTTP 500");
    expect(second.wait?.cooldown).toEqual({
      delayMs: 5 * 60_000,
      doubling: true,
      limitMs: 60 * 60_000,
      retryAfterMs: 0,
    });
    // The next chunk resends the refused page and advances past it.
    const third = await chunk(second.result.cursor);
    expect(third.wait).toBeNull();
    expect(third.result.pagesProcessed).toBe(8);
    expect(statuses).toEqual([500, 200, 200, 500, ...Array(8).fill(200)]);
    expect(served).toBe(10);
  } finally {
    fetchSpy.mockRestore();
  }
});
