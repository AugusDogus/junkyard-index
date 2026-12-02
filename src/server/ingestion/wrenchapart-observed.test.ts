import { afterEach, expect, test } from "bun:test";
import { Effect } from "effect";
import fixture from "./fixtures/wrenchapart-sample.json";
import { streamWrenchApartInventoryWithRequestGate } from "./wrenchapart-connector";
import {
  acceptedWrenchApartChunks,
  captureWrenchApartChunk,
  wrenchApartCaptureDay,
  wrenchApartDigest,
} from "./wrenchapart-observed";
import type { WrenchApartChunkArchive } from "./wrenchapart-observed";

const originalFetch = globalThis.fetch;
const origin = "https://api.wrenchapart.com";
const identity = {
  day: new Date().toISOString().slice(0, 10),
  runId: "fixture-run",
  afterLocationId: 0,
};
const directory = JSON.stringify([fixture.location], null, 1) + "\n";
const catalog = JSON.stringify([fixture.vehicle], null, 2) + " \n";
const crawl = () =>
  Effect.runPromise(
    streamWrenchApartInventoryWithRequestGate(
      { onBatch: () => Effect.void },
      (request) => request,
    ),
  );

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function mockCatalog(redirected = false) {
  const sent: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL) => {
      const url = String(input);
      const isDirectory = url.endsWith("/locations");
      sent.push(url);
      const response = new Response(isDirectory ? directory : catalog);
      Object.defineProperty(response, "url", {
        value: redirected && !isDirectory ? origin + "/elsewhere" : url,
      });
      return response;
    },
    { preconnect: originalFetch.preconnect },
  );
  return sent;
}

test("the ordinary checkpoint retains exact decoded response bytes without another supplier fetch", async () => {
  const sent = mockCatalog();
  const archived: WrenchApartChunkArchive[] = [];
  const { value, receipt } = await captureWrenchApartChunk(
    identity,
    async (chunk) => {
      archived.push(chunk);
      return "a".repeat(64);
    },
    crawl,
  );

  expect(sent).toEqual([
    origin + "/locations",
    origin + "/v1/vehicles?locationId=2",
  ]);
  expect(value).toMatchObject({
    count: 1,
    pagesProcessed: 1,
    status: "complete",
  });
  expect(receipt).toEqual({
    day: identity.day,
    afterLocationId: 0,
    locationId: 2,
    sha256: "a".repeat(64),
  });
  expect(archived).toHaveLength(1);
  expect(archived[0]?.directory.body.toString()).toBe(directory);
  expect(archived[0]?.catalog.body.toString()).toBe(catalog);
  expect(archived[0]?.catalog.receipt.sha256).toBe(
    wrenchApartDigest(Buffer.from(catalog)),
  );
});

test("a redirected response withholds evidence without changing the ordinary checkpoint", async () => {
  const sent = mockCatalog(true);
  const { value, receipt } = await captureWrenchApartChunk(
    identity,
    async () => {
      throw new Error("Redirected body must not be archived");
    },
    crawl,
  );

  expect(sent).toHaveLength(2);
  expect(value).toMatchObject({ count: 1, status: "complete" });
  expect(receipt).toBeNull();
});

test("private retention failure withholds evidence without retrying the yard", async () => {
  const sent = mockCatalog();
  const { value, receipt } = await captureWrenchApartChunk(
    identity,
    async () => {
      throw new Error("Private object unavailable");
    },
    crawl,
  );

  expect(sent).toHaveLength(2);
  expect(value).toMatchObject({ count: 1, status: "complete" });
  expect(receipt).toBeNull();
});

test("acceptance requires a complete same-day winning checkpoint chain", () => {
  const one = {
    day: identity.day,
    afterLocationId: 0,
    locationId: 2,
    sha256: "a".repeat(64),
  };
  const two = {
    day: identity.day,
    afterLocationId: 2,
    locationId: 4,
    sha256: "b".repeat(64),
  };
  expect(acceptedWrenchApartChunks(identity.day, 2, [one, two])).toEqual([
    one,
    two,
  ]);
  expect(acceptedWrenchApartChunks(identity.day, 2, [one, null])).toBeNull();
  expect(acceptedWrenchApartChunks(identity.day, 2, [two, one])).toBeNull();
  expect(
    acceptedWrenchApartChunks(identity.day, 2, [
      one,
      { ...two, day: "2026-12-04" },
    ]),
  ).toBeNull();
  expect(
    wrenchApartCaptureDay("2026-12-03", new Date("2026-12-03T20:00:00Z")),
  ).toBe("2026-12-03");
  expect(
    wrenchApartCaptureDay("2026-12-03", new Date("2026-12-04T00:00:00Z")),
  ).toBeUndefined();
});
