import { afterEach, expect, test } from "bun:test";
import { Effect } from "effect";
import { streamPullsavewaInventoryWithRequestGate } from "./pullsavewa-connector";
import { PullsavewaCursorSchema } from "./pullsavewa-cursor";
import {
  pullsavewaTestHome,
  pullsavewaTestPage,
  pullsavewaTestRow,
} from "./pullsavewa-test-fixtures";
import type { PullsavewaCanonicalVehicle } from "./pullsavewa-transform";
import { PULLSAVEWA_YARDS } from "./pullsavewa-yard-metadata";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});
const gate = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect;
const rows = (start: number) =>
  Array.from({ length: 21 }, (_, i) => pullsavewaTestRow(start + i));

function mockSource(
  mead = rows(1),
  spokane = rows(101),
  mutate: (url: string, body: string) => string = (_url, body) => body,
) {
  const bodies = new Map<string, string>();
  for (const yard of PULLSAVEWA_YARDS) {
    const records = yard.code === "mead" ? mead : spokane;
    bodies.set(yard.websiteUrl, pullsavewaTestHome(yard));
    bodies.set(yard.inventoryUrl, pullsavewaTestPage("first", records));
    bodies.set(
      yard.inventoryUrl + "?recperpage=ALL",
      pullsavewaTestPage("all", records),
    );
    bodies.set(
      yard.inventoryUrl + "?start=21",
      pullsavewaTestPage("last", records),
    );
  }
  const requests: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      requests.push(url);
      const body = bodies.get(url);
      if (body === undefined) throw new Error("Unexpected native URL " + url);
      return new Response(mutate(url, body), {
        headers: { "Content-Type": "text/html" },
      });
    },
    { preconnect: originalFetch.preconnect },
  );
  return requests;
}

test("Pull & Save emits two physically owned catalogs with required fields and rejected presence", async () => {
  const firstRows = rows(1);
  firstRows[0] = pullsavewaTestRow(1, { make: "" });
  const requests = mockSource(firstRows);
  const vehicles: PullsavewaCanonicalVehicle[] = [];
  const yards: string[] = [];
  const result = await Effect.runPromise(
    streamPullsavewaInventoryWithRequestGate(
      {
        maxPages: 2,
        onBatch: (batch) =>
          Effect.sync(() => {
            vehicles.push(...batch);
          }),
        onYards: (batch) =>
          Effect.sync(() => {
            yards.push(...batch.map((yard) => yard.code));
          }),
      },
      gate,
    ),
  );
  expect(result.status).toBe("complete");
  expect(result.count).toBe(41);
  expect(result.accounting).toEqual({
    recordsProcessed: 42,
    recordsExcluded: 0,
    recordsRejected: 1,
    duplicateVehicles: 0,
  });
  expect(result.observedVins).toEqual(["2CNALBEW8A0000001"]);
  expect(vehicles).toHaveLength(41);
  expect(vehicles[0]).toMatchObject({
    source: "pullsavewa",
    make: "Chevrolet",
    imageUrl: null,
    color: null,
    locationCode: "mead",
  });
  expect(yards).toEqual(["mead", "spokane"]);
  expect(requests).toHaveLength(8);
  expect(
    result.warnings?.some((warning) => warning.includes("90% accurate")),
  ).toBe(true);
});

test("Pull & Save serialized resume retains cross-yard identities and retries no failed callbacks", async () => {
  const requests = mockSource();
  const first = await Effect.runPromise(
    streamPullsavewaInventoryWithRequestGate(
      { onBatch: () => Effect.void },
      gate,
    ),
  );
  const cursor = PullsavewaCursorSchema.parse(
    JSON.parse(JSON.stringify(first.cursor)),
  );
  expect(first.status).toBe("paused");
  expect(cursor.phase).toBe("yards");
  await expect(
    Effect.runPromise(
      streamPullsavewaInventoryWithRequestGate(
        {
          startCursor: cursor,
          onBatch: () => Effect.fail(new Error("batch failed")),
        },
        gate,
      ),
    ),
  ).rejects.toThrow("batch failed");
  const last = await Effect.runPromise(
    streamPullsavewaInventoryWithRequestGate(
      { startCursor: cursor, onBatch: () => Effect.void },
      gate,
    ),
  );
  expect(last.status).toBe("complete");
  expect(last.count).toBe(21);
  expect(
    requests.filter((url) => url === PULLSAVEWA_YARDS[0].inventoryUrl),
  ).toHaveLength(1);
});

test("Pull & Save blocks duplicate VINs within or across resumed yards before emitting", async () => {
  const duplicate = rows(101);
  duplicate[0] = pullsavewaTestRow(101, { vin: "2CNALBEW8A0000001" });
  mockSource(rows(1), duplicate);
  const first = await Effect.runPromise(
    streamPullsavewaInventoryWithRequestGate(
      { onBatch: () => Effect.void },
      gate,
    ),
  );
  await expect(
    Effect.runPromise(
      streamPullsavewaInventoryWithRequestGate(
        { startCursor: first.cursor, onBatch: () => Effect.void },
        gate,
      ),
    ),
  ).rejects.toThrow("Duplicate");
  const within = rows(1);
  within[1] = pullsavewaTestRow(2, { vin: "2CNALBEW8A0000001" });
  mockSource(within);
  await expect(
    Effect.runPromise(
      streamPullsavewaInventoryWithRequestGate(
        { onBatch: () => Effect.void },
        gate,
      ),
    ),
  ).rejects.toThrow("Duplicate");
});

test("Pull & Save retains the per-yard 10% reject limit", async () => {
  const rejected = rows(1);
  for (let i = 0; i < 3; i++)
    rejected[i] = pullsavewaTestRow(i + 1, { make: "" });
  mockSource(rejected);
  let batches = 0;
  await expect(
    Effect.runPromise(
      streamPullsavewaInventoryWithRequestGate(
        {
          onBatch: () =>
            Effect.sync(() => {
              batches++;
            }),
        },
        gate,
      ),
    ),
  ).rejects.toThrow("10%");
  expect(batches).toBe(0);
});

test("Pull & Save blocks changed native ownership and narrowed search before ALL requests", async () => {
  for (const mutation of [
    (url: string, body: string) =>
      url === PULLSAVEWA_YARDS[0].websiteUrl
        ? body.replace("11125", "99999")
        : body,
    (url: string, body: string) =>
      url === PULLSAVEWA_YARDS[0].inventoryUrl
        ? body.replace('name="psearch" value=""', 'name="psearch" value="FORD"')
        : body,
    (url: string, body: string) =>
      url === PULLSAVEWA_YARDS[0].inventoryUrl
        ? body.replace("filterList = null", 'filterList = { make: "FORD" }')
        : body,
  ]) {
    const requests = mockSource(rows(1), rows(101), mutation);
    await expect(
      Effect.runPromise(
        streamPullsavewaInventoryWithRequestGate(
          { onBatch: () => Effect.void },
          gate,
        ),
      ),
    ).rejects.toThrow();
    expect(requests.some((url) => url.includes("recperpage=ALL"))).toBe(false);
  }
});

test("Pull & Save complete checkpoint makes no requests and rejects inconsistent cursors", async () => {
  const requests = mockSource();
  const result = await Effect.runPromise(
    streamPullsavewaInventoryWithRequestGate(
      {
        startCursor: { source: "pullsavewa", phase: "complete" },
        onBatch: () => Effect.void,
      },
      gate,
    ),
  );
  expect(result.count).toBe(0);
  expect(requests).toEqual([]);
  expect(
    PullsavewaCursorSchema.safeParse({
      source: "pullsavewa",
      phase: "yards",
      nextYard: 1,
      processed: 2,
      emitted: 1,
      rejected: 0,
      vins: ["2CNALBEW8A0000001"],
    }).success,
  ).toBe(false);
});

test("Pull & Save never retries a denied native response", async () => {
  let requests = 0;
  globalThis.fetch = Object.assign(
    async () => {
      requests++;
      return new Response("Forbidden", {
        status: 403,
        headers: { "Content-Type": "text/html" },
      });
    },
    { preconnect: originalFetch.preconnect },
  );
  await expect(
    Effect.runPromise(
      streamPullsavewaInventoryWithRequestGate(
        { onBatch: () => Effect.void },
        gate,
      ),
    ),
  ).rejects.toThrow("403");
  expect(requests).toBe(1);
});

test("Pull & Save rejects 404 photos to null, keeps 200 photos, caches verified URLs, and retries misses after backoff", async () => {
  const okPhoto =
    "https://newautopart.net/includes/pullandsave/mead_photos/307879_01.jpg";
  const missingPhoto =
    "https://newautopart.net/includes/pullandsave/mead_photos/312619_01.jpg";
  const spokanePhoto =
    "https://newautopart.net/includes/pullandsave/spokane_photos/401111_01.jpg";
  const mead = rows(1);
  mead[0] = pullsavewaTestRow(1, { photo: okPhoto });
  mead[1] = pullsavewaTestRow(2, { photo: missingPhoto });
  const spokane = rows(101);
  spokane[0] = pullsavewaTestRow(101, { photo: spokanePhoto });

  const bodies = new Map<string, string>();
  for (const yard of PULLSAVEWA_YARDS) {
    const records = yard.code === "mead" ? mead : spokane;
    bodies.set(yard.websiteUrl, pullsavewaTestHome(yard));
    bodies.set(yard.inventoryUrl, pullsavewaTestPage("first", records));
    bodies.set(
      yard.inventoryUrl + "?recperpage=ALL",
      pullsavewaTestPage("all", records),
    );
    bodies.set(
      yard.inventoryUrl + "?start=21",
      pullsavewaTestPage("last", records),
    );
  }

  let missingUploaded = false;
  const photoProbes: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      const html = bodies.get(url);
      if (html !== undefined) {
        return new Response(html, { headers: { "Content-Type": "text/html" } });
      }
      expect(init?.method).toBe("HEAD");
      expect(init?.redirect).toBe("manual");
      photoProbes.push(url);
      if (url === missingPhoto && !missingUploaded) {
        return new Response("Not Found", {
          status: 404,
          headers: { "Content-Type": "text/html" },
        });
      }
      return new Response(null, {
        status: 200,
        headers: { "Content-Type": "image/jpeg" },
      });
    },
    { preconnect: originalFetch.preconnect },
  );

  const day0 = Date.UTC(2026, 11, 27, 12, 0, 0);
  const run1Vehicles: PullsavewaCanonicalVehicle[] = [];
  const run1 = await Effect.runPromise(
    streamPullsavewaInventoryWithRequestGate(
      {
        maxPages: 2,
        now: () => day0,
        onBatch: (batch) =>
          Effect.sync(() => {
            run1Vehicles.push(...batch);
          }),
      },
      gate,
    ),
  );
  expect(run1.status).toBe("complete");
  expect(photoProbes.sort()).toEqual(
    [missingPhoto, okPhoto, spokanePhoto].sort(),
  );
  expect(
    run1Vehicles.find((v) => v.vin === "2CNALBEW8A0000001")?.imageUrl,
  ).toBe(okPhoto);
  expect(
    run1Vehicles.find((v) => v.vin === "2CNALBEW8A0000002")?.imageUrl,
  ).toBeNull();
  expect(
    run1Vehicles.find((v) => v.vin === "2CNALBEW8A0000101")?.imageUrl,
  ).toBe(spokanePhoto);

  // Night 2 (12h later): verified OK and backoff-scheduled 404 both skip probing.
  photoProbes.length = 0;
  const run2Vehicles: PullsavewaCanonicalVehicle[] = [];
  const run2 = await Effect.runPromise(
    streamPullsavewaInventoryWithRequestGate(
      {
        maxPages: 2,
        previousCursor: JSON.parse(JSON.stringify(run1.cursor)),
        now: () => day0 + 12 * 60 * 60 * 1000,
        onBatch: (batch) =>
          Effect.sync(() => {
            run2Vehicles.push(...batch);
          }),
      },
      gate,
    ),
  );
  expect(run2.status).toBe("complete");
  expect(photoProbes).toEqual([]);
  expect(
    run2Vehicles.find((v) => v.vin === "2CNALBEW8A0000001")?.imageUrl,
  ).toBe(okPhoto);
  expect(
    run2Vehicles.find((v) => v.vin === "2CNALBEW8A0000002")?.imageUrl,
  ).toBeNull();

  // Day +1 (24h later): only the previously-404 photo is re-probed; once uploaded, it flips to ok.
  missingUploaded = true;
  photoProbes.length = 0;
  const run3Vehicles: PullsavewaCanonicalVehicle[] = [];
  const run3 = await Effect.runPromise(
    streamPullsavewaInventoryWithRequestGate(
      {
        maxPages: 2,
        previousCursor: JSON.parse(JSON.stringify(run2.cursor)),
        now: () => day0 + 24 * 60 * 60 * 1000,
        onBatch: (batch) =>
          Effect.sync(() => {
            run3Vehicles.push(...batch);
          }),
      },
      gate,
    ),
  );
  expect(run3.status).toBe("complete");
  expect(photoProbes).toEqual([missingPhoto]);
  expect(
    run3Vehicles.find((v) => v.vin === "2CNALBEW8A0000002")?.imageUrl,
  ).toBe(missingPhoto);
});

test("Pull & Save chunks photo verification across cursors and aborts cleanly on 429", async () => {
  const mead = rows(1).map((_, index) =>
    pullsavewaTestRow(index + 1, {
      photo: `https://newautopart.net/includes/pullandsave/mead_photos/${300001 + index}_01.jpg`,
    }),
  );
  const spokane = rows(101);
  const bodies = new Map<string, string>();
  for (const yard of PULLSAVEWA_YARDS) {
    const records = yard.code === "mead" ? mead : spokane;
    bodies.set(yard.websiteUrl, pullsavewaTestHome(yard));
    bodies.set(yard.inventoryUrl, pullsavewaTestPage("first", records));
    bodies.set(
      yard.inventoryUrl + "?recperpage=ALL",
      pullsavewaTestPage("all", records),
    );
    bodies.set(
      yard.inventoryUrl + "?start=21",
      pullsavewaTestPage("last", records),
    );
  }
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      const html = bodies.get(url);
      if (html !== undefined) {
        return new Response(html, { headers: { "Content-Type": "text/html" } });
      }
      return new Response(null, {
        status: url.endsWith("300002_01.jpg") ? 404 : 200,
        headers: { "Content-Type": "image/jpeg" },
      });
    },
    { preconnect: originalFetch.preconnect },
  );

  const emitted: PullsavewaCanonicalVehicle[] = [];
  let cursor = undefined;
  let chunks = 0;
  while (true) {
    const result = await Effect.runPromise(
      streamPullsavewaInventoryWithRequestGate(
        {
          startCursor: cursor,
          maxPhotoChecksPerChunk: 8,
          onBatch: (batch) =>
            Effect.sync(() => {
              emitted.push(...batch);
            }),
        },
        gate,
      ),
    );
    chunks++;
    cursor = PullsavewaCursorSchema.parse(
      JSON.parse(JSON.stringify(result.cursor)),
    );
    if (result.status === "complete") break;
  }
  expect(chunks).toBe(4);
  expect(emitted).toHaveLength(42);
  expect(
    emitted.find((v) => v.vin === "2CNALBEW8A0000002")?.imageUrl,
  ).toBeNull();
  expect(emitted.find((v) => v.vin === "2CNALBEW8A0000001")?.imageUrl).toBe(
    "https://newautopart.net/includes/pullandsave/mead_photos/300001_01.jpg",
  );

  let batchesOnBlocked = 0;
  await expect(
    Effect.runPromise(
      streamPullsavewaInventoryWithRequestGate(
        {
          checkPhoto: () => Effect.succeed({ kind: "blocked", status: 429 }),
          onBatch: () =>
            Effect.sync(() => {
              batchesOnBlocked++;
            }),
        },
        gate,
      ),
    ),
  ).rejects.toThrow("429");
  expect(batchesOnBlocked).toBe(0);
});
