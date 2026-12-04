import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { Effect } from "effect";
import {
  acquirePipesCensus,
  PipesInventoryLag,
  type PipesDocument,
  type PipesRequest,
} from "./pipes-acquisition.ts";
import { InvalidPublicVinplusCensus } from "./controls.ts";
import {
  pipesTestConfig,
  pipesTestDirections,
  pipesTestInventory,
  pipesTestNative,
  pipesTestOwner,
  pipesTestRecord,
  pipesTestSearch,
} from "./pipes-test-fixtures.ts";
import {
  PIPES_CONFIG_URL,
  PIPES_DIRECTIONS_URL,
  PIPES_INVENTORY_URL,
  PIPES_ORIGIN,
  PIPES_SEARCH_URL,
} from "./pipes-yard.ts";

const run = { day: "2026-12-03", runId: "10000000-0000-4000-8000-000000000001" };
const hash = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

function bodies(accepted: number, nativeOnly: number, invalid: number, apiOnly = 0) {
  const count = accepted + nativeOnly + invalid + apiOnly;

  const stocks = Array.from(
    { length: count },
    (_, i) => "STK" + String(40000 + i).padStart(6, "0"),
  );

  const rows = stocks.slice(0, count - apiOnly).map((stock, i) => {
    const photo = "https://www.pipesupullit.net/PipesPhotos/" + stock + ".jpg";

    return {
      ...pipesTestNative,
      stock,
      photos: [photo],
      images: [photo],
      rawYear: i >= accepted + nativeOnly ? "" : "2010",
    };
  });

  const records = stocks.flatMap((stock, i) =>
    i < accepted || i >= count - apiOnly
      ? [{ ...pipesTestRecord, stock, vin: "1FAHP3FN0AW" + String(i).padStart(6, "0") }]
      : [],
  );

  const pages = new Map([
    [PIPES_ORIGIN + "/", pipesTestOwner],
    [PIPES_DIRECTIONS_URL, pipesTestDirections],
    [PIPES_CONFIG_URL, pipesTestConfig],
    [PIPES_SEARCH_URL, pipesTestSearch(records)],
    [PIPES_INVENTORY_URL, pipesTestInventory(rows)],
  ]);

  return (request: PipesRequest): PipesDocument => {
    const { control, attempt, ordinal } = request;

    const text =
      control.method === "POST" && control.body === "VehicleMake=&VehicleModel="
        ? pipesTestInventory([])
        : pages.get(control.target);

    if (!text) throw new Error("Unexpected fixture URL");
    const bytes = Buffer.from(text);
    const at = new Date(Date.parse(run.day + "T07:00:00Z") + ordinal * 1000).toISOString();

    return {
      attemptId: attempt.attemptId,
      logicalKeySha256: attempt.logicalKeySha256,
      admittedAt: at,
      finishedAt: at,
      status: 200,
      contentType: request.accept,
      bytes,
      sha256: hash(bytes),
    };
  };
}

test("Pipes accepts exactly 10% rejection and distinguishes selector lag from invalid fields", async () => {
  const read = (a: number, n: number, i: number, q: number) => {
    const document = bodies(a, n, i, q);

    return Effect.runPromise(acquirePipesCensus(run, (req) => Effect.succeed(document(req))));
  };

  expect((await read(9, 1, 0, 0)).accounting).toEqual({
    accepted: 9,
    rejected: 1,
    processed: 10,
    duplicates: 0,
  });
  const lag = read(7, 1, 1, 1);
  await expect(lag).rejects.toBeInstanceOf(PipesInventoryLag);
  await expect(lag).rejects.toMatchObject({
    processed: 10,
    rejected: 3,
    nativeOnly: 1,
    apiOnly: 1,
    invalid: 1,
  });
  await expect(read(7, 1, 2, 0)).rejects.toBeInstanceOf(InvalidPublicVinplusCensus);
  await expect(read(0, 2, 0, 0)).rejects.toBeInstanceOf(InvalidPublicVinplusCensus);
});

test("A replayed ordinal retains its send ID but binds the receipt to the original run and wire request", async () => {
  const document = bodies(1, 0, 0);
  const requests: PipesRequest[] = [];

  const first = await Effect.runPromise(
    acquirePipesCensus(run, (req) => {
      requests.push(req);

      return Effect.succeed(document(req));
    }),
  );

  expect(first.pages).toBe(13);
  expect(new Set(requests.map((r) => r.attempt.attemptId)).size).toBe(13);
  const other = { ...run, runId: "20000000-0000-4000-8000-000000000002" };
  let calls = 0;

  const read = acquirePipesCensus(other, (req) => {
    const prior = requests[calls++];

    if (!prior) throw new Error("Missing original request");
    expect(req.attempt.attemptId).toBe(prior.attempt.attemptId);

    return Effect.succeed(document(prior));
  });

  await expect(Effect.runPromise(read)).rejects.toThrow(/ordinal 0/);
  expect(calls).toBe(1);
});

test("An invalid date or unresolved attempt stops before another control is read", async () => {
  const stop = Effect.fail(new Error("Await the original admitted attempt"));
  let calls = 0;
  const document = bodies(1, 0, 0);

  const read = (req: PipesRequest) => {
    calls++;

    return req.ordinal === 4 ? stop : Effect.succeed(document(req));
  };

  await expect(
    Effect.runPromise(acquirePipesCensus({ ...run, day: "2026-02-30" }, read)),
  ).rejects.toThrow(/UTC date/);
  expect(calls).toBe(0);
  await expect(Effect.runPromise(acquirePipesCensus(run, read))).rejects.toThrow(
    /original admitted/,
  );
  expect(calls).toBe(5);
});

test("Pipes reserves a full response before asking for another document", async () => {
  let calls = 0;
  const document = bodies(1, 0, 0);

  const census = acquirePipesCensus(run, (req) => {
    calls++;
    const doc = document(req);
    // Trailing whitespace preserves both the HTML and JSON fixtures.
    const bytes = Buffer.alloc(req.maximumBytes, " ");
    bytes.set(doc.bytes);

    return Effect.succeed({ ...doc, bytes, sha256: hash(bytes) });
  });

  await expect(Effect.runPromise(census)).rejects.toThrow(/full-response byte allowance/);
  expect(calls).toBe(8);
});

test("Pipes refuses an unverified response before parsing its bytes", async () => {
  const document = bodies(1, 0, 0);

  const substitutions: Partial<PipesDocument>[] = [
    { status: 206 },
    { contentType: "application/json" },
    { sha256: hash("") },
    { finishedAt: "2026-12-04T00:00:00.000Z" },
    { finishedAt: "invalid" },
  ];

  for (const substitution of substitutions) {
    let calls = 0;

    const census = acquirePipesCensus(run, (req) => {
      calls++;

      return Effect.succeed({ ...document(req), ...substitution });
    });

    await expect(Effect.runPromise(census)).rejects.toThrow(/ordinal 0/);
    expect(calls).toBe(1);
  }
});
