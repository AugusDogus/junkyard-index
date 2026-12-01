import { afterEach, expect, test } from "bun:test";
import { Effect, Fiber, TestClock, TestContext } from "effect";
import { z } from "zod";
import {
  fetchPullapartLocations,
  fetchPullapartMakesOnYard,
  fetchPullapartVehicleExtendedInfo,
  fetchPullapartVehicleImage,
  fetchZipGeo,
  searchPullapartVehicles,
} from "./pullapart-client";
import { type CrawlDocumentAttempt } from "./crawl-permit";
import { type permittedCrawlDocument } from "./permitted-yard-get";
import { fetchProviderResponse } from "./provider-http-client";
import { pullapartDispatch } from "./pullapart-permit";

const originalFetch = globalThis.fetch;
const envKeys = [
  "PULLAPART_SHARED_BUDGET",
  "CRAWL_BUDGET_ORIGIN",
  "CRAWL_BUDGET_VERCEL_KEY",
] as const;
const originalEnv = envKeys.map((key) => [key, process.env[key]] as const);
afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const [key, value] of originalEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const budget = {
  origin:
    "https://junkyard-index-rewrite-crawlbu-fixture.augusdogus.workers.dev",
  key: "d".repeat(64),
};
const configure = () => {
  process.env.PULLAPART_SHARED_BUDGET = "true";
  process.env.CRAWL_BUDGET_ORIGIN = budget.origin;
  process.env.CRAWL_BUDGET_VERCEL_KEY = budget.key;
};
const endpoint = "https://inventoryservice.pullapart.com/Vehicle/Search";
const query = JSON.stringify({
  Locations: [3],
  MakeID: 9,
  Models: [],
  Years: [],
});
const signal = () => AbortSignal.timeout(10_000);

test("missing or invalid provider admission configuration fails before any authority or upstream call", async () => {
  let calls = 0;
  globalThis.fetch = Object.assign(async () => {
    calls++;
    return new Response("[]");
  }, originalFetch);
  for (const value of ["", "yes", "1", " true", "TRUE", "true"]) {
    process.env.PULLAPART_SHARED_BUDGET = value;
    delete process.env.CRAWL_BUDGET_ORIGIN;
    delete process.env.CRAWL_BUDGET_VERCEL_KEY;
    expect(
      await Effect.runPromise(Effect.isFailure(fetchPullapartLocations())),
    ).toBe(true);
  }
  configure();
  process.env.CRAWL_BUDGET_VERCEL_KEY = "wrong";
  expect(
    await Effect.runPromise(Effect.isFailure(fetchPullapartLocations())),
  ).toBe(true);
  expect(calls).toBe(0);
});

test("unarmed requests retain ordinary headers, bytes and optional 404 behavior even if another provider has a budget", async () => {
  configure();
  process.env.CRAWL_BUDGET_VERCEL_KEY = "irrelevant";
  const requests: Array<[string, RequestInit | undefined]> = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push([String(input), init]);
      return new Response(null, { status: 404 });
    },
    originalFetch,
  );
  for (const state of ["unset", "false"]) {
    if (state === "unset") delete process.env.PULLAPART_SHARED_BUDGET;
    else process.env.PULLAPART_SHARED_BUDGET = "false";
    expect(
      await Effect.runPromise(
        fetchPullapartVehicleImage({ locationId: 3, ticketId: 14, lineId: 1 }),
      ),
    ).toBeNull();
    expect(
      await Effect.runPromise(
        Effect.isFailure(searchPullapartVehicles({ locationId: 3, makeId: 9 })),
      ),
    ).toBe(true);
  }
  expect(requests.length).toBe(4);
  for (const [url, options] of requests) {
    expect(new Headers(options?.headers).get("user-agent")).toContain(
      "Mozilla/5.0",
    );
    if (url === endpoint)
      expect([options?.method, options?.body]).toEqual(["POST", query]);
    else
      expect(url).toBe(
        "https://imageservice.pullapart.com/img/retrieveimage/?locID=3&ticketID=14&lineID=1&programID=35&imageIndex=1",
      );
  }
});

test("all six provider reads fail closed at a deferred authority, with grants scoped to the publishing yard or exact discovery URL", async () => {
  configure();
  const route = z.object({
    id: z.string().uuid(),
    source: z.literal("pullapart"),
    destination: z.discriminatedUnion("kind", [
      z.object({
        kind: z.literal("discovery"),
        method: z.literal("GET"),
        url: z.string().url(),
      }),
      z.object({
        kind: z.literal("inventory"),
        localYard: z.string(),
        url: z.string().url(),
      }),
    ]),
  });
  const requests: Array<z.infer<typeof route>> = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe(budget.origin + "/v1/vercel/admit");
      if (typeof init?.body !== "string") throw new Error("missing admission");
      requests.push(route.parse(JSON.parse(init.body)));
      return Response.json({ decision: "defer" });
    },
    originalFetch,
  );
  const vehicle = { locationId: 3, ticketId: 14, lineId: 1 };
  const outcomes = await Promise.all([
    Effect.runPromise(Effect.isFailure(fetchPullapartLocations())),
    Effect.runPromise(Effect.isFailure(fetchZipGeo("90210-1111"))),
    Effect.runPromise(Effect.isFailure(fetchPullapartMakesOnYard(3))),
    Effect.runPromise(
      Effect.isFailure(searchPullapartVehicles({ locationId: 3, makeId: 9 })),
    ),
    Effect.runPromise(
      Effect.isFailure(fetchPullapartVehicleExtendedInfo(vehicle)),
    ),
    Effect.runPromise(Effect.isFailure(fetchPullapartVehicleImage(vehicle))),
  ]);
  expect(outcomes.every((failed) => failed)).toBe(true);
  expect(requests.length).toBe(6);
  expect(new Set(requests.map((r) => r.id)).size).toBe(6);
  expect(
    requests
      .map((r) =>
        r.destination.kind === "inventory"
          ? r.destination.localYard
          : r.destination.url,
      )
      .sort(),
  ).toEqual([
    "3",
    "3",
    "3",
    "3",
    "https://api.zippopotam.us/us/90210",
    "https://externalinterchangeservice.pullapart.com/interchange/GetLocations",
  ]);
});

test("an armed 429 retry is a fresh permitted POST with the identical exact single-yard body", async () => {
  const attempts: CrawlDocumentAttempt[] = [];
  const permitted: typeof permittedCrawlDocument = async (
    _budget,
    attempt,
    headers,
    _signal,
    read,
  ) => {
    expect(new Headers(headers).get("user-agent")).toContain("Mozilla/5.0");
    attempts.push(attempt);
    const response =
      attempts.length === 1
        ? new Response("", { status: 429, headers: { "retry-after": "1" } })
        : Response.json([]);
    return read(response, {
      id: crypto.randomUUID(),
      receivedAt: Date.now(),
      markChallenge: () => {},
    });
  };
  const response = await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* fetchProviderResponse({
        url: endpoint,
        yard: "3",
        context: "fixture",
        method: "POST",
        body: query,
        dispatch: pullapartDispatch(budget, permitted),
        retry: { retryLimit: 1, jitter: false, retryBaseDelayMs: 1 },
      }).pipe(Effect.fork);
      yield* TestClock.adjust("2 seconds");
      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(TestContext.TestContext)),
  );
  expect(response.status).toBe(200);
  expect(attempts).toEqual(
    Array(2).fill({
      source: "pullapart",
      destination: { kind: "inventory", localYard: "3", url: endpoint },
      wire: { method: "POST", body: query },
    }),
  );
});

test("invalid yard/URL/method combinations never reach admission, and a challenged enrichment 404 is terminal", async () => {
  let sends = 0,
    blocks = 0;
  const permitted: typeof permittedCrawlDocument = async (
    _budget,
    _attempt,
    _headers,
    _signal,
    read,
  ) => {
    sends++;
    return read(
      new Response("<title>Just a moment</title>", {
        status: 404,
        headers: { "content-type": "text/html" },
      }),
      {
        id: crypto.randomUUID(),
        receivedAt: Date.now(),
        markChallenge: () => {
          blocks++;
        },
      },
    );
  };
  const dispatch = pullapartDispatch(budget, permitted);
  for (const [url, yard, method, body] of [
    [endpoint, "4", "POST", query],
    [endpoint, "3", "GET", query],
    [
      endpoint,
      "3",
      "POST",
      JSON.stringify({ Locations: [3, 4], MakeID: 9, Models: [], Years: [] }),
    ],
    [endpoint + "?admin", "3", "POST", query],
    ["https://api.zippopotam.us/us/90210?next=x", undefined, "GET", undefined],
    [
      "https://inventoryservice.pullapart.com/VehicleExtendedInfo/3/14/1",
      "4",
      "GET",
      undefined,
    ],
  ] as const)
    await expect(
      dispatch(url, { method, body, signal: signal() }, yard),
    ).rejects.toThrow();
  expect(sends).toBe(0);
  await expect(
    dispatch(
      "https://imageservice.pullapart.com/img/retrieveimage/?locID=3&ticketID=14&lineID=1&programID=35&imageIndex=1",
      { signal: signal() },
      "3",
    ),
  ).rejects.toThrow("challenge");
  expect([sends, blocks]).toEqual([1, 1]);
});
