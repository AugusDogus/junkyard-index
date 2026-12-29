import { afterAll, beforeAll, expect, test } from "bun:test";
import { PgliteClient } from "@effect/sql-pglite";
import { Effect, ManagedRuntime } from "effect";
import { SqlClient } from "effect/sql";
import { readBodyTypes, withStandIns } from "./stand-ins.ts";
import { YardReadCache } from "./yard/read-cache.ts";

const db = ManagedRuntime.make(PgliteClient.layer());

const crewCab = { vin: "1FTFW1EV0AKA23366", year: 2010, make: "Ford", model: "F-150" };
const sedan = { vin: "3FAHP07Z68R265946", year: 2008, make: "Ford", model: "Fusion" };
const undecoded = { vin: "1C3CCBBB1DN580399", year: 2013, make: "Chrysler", model: "200" };
const old = { vin: "3R67F100001", year: 1963, make: "Ford", model: "Fairlane" };

beforeAll(
  () =>
    db.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE SCHEMA inventory`;
        yield* sql`CREATE TABLE inventory.vin_decode_cache (pattern text PRIMARY KEY, data jsonb)`;
        yield* sql`INSERT INTO inventory.vin_decode_cache(pattern, data) VALUES
          ('v2:1FTFW1EVAK:2010', '{"bodyClass":"Pickup"}'),
          ('v2:3FAHP07Z8R:2008', '{"bodyClass":"Sedan/Saloon"}'),
          ('v2:1C3CCBBBDN:2013', NULL)`;
      }),
    ),
  30_000,
);

afterAll(() => db.dispose());

test("a page's cars get the shape stored for their VIN pattern", async () => {
  const bodies = await db.runPromise(readBodyTypes([crewCab, sedan, undecoded, old]));

  expect(Object.fromEntries(bodies)).toEqual({
    [crewCab.vin]: "crew",
    [sedan.vin]: "sedan",
    [undecoded.vin]: null,
    [old.vin]: null,
  });
});

test("every card names its drawing, and only cars without a photo bring theirs", async () => {
  const { page, needed } = await db.runPromise(
    withStandIns({
      nbHits: 4,
      hits: [
        { ...crewCab, imageUrl: "https://photos.test/1.jpg" },
        { ...sedan, imageUrl: null, color: "Green" },
        { ...undecoded, imageUrl: " " },
        { objectID: "partial" },
      ],
    }),
  );

  expect(page.nbHits).toBe(4);
  expect(page.hits).toEqual([
    {
      ...crewCab,
      imageUrl: "https://photos.test/1.jpg",
      bodyType: "crew",
      drawing: "ford_f150-2009",
    },
    { ...sedan, imageUrl: null, color: "Green", bodyType: "sedan", drawing: "ford_fusion-2006" },
    { ...undecoded, imageUrl: " ", bodyType: null, drawing: "covered" },
    { objectID: "partial" },
  ]);
  expect(needed).toBe("ford_fusion-2006:sedan,covered");
});

test("a page where every car has a photo needs no drawing", async () => {
  const { needed } = await db.runPromise(
    withStandIns({ hits: [{ ...sedan, imageUrl: "https://photos.test/1.jpg" }] }),
  );

  expect(needed).toBe("");
});

test("readBodyTypes reuses per-isolate cached patterns, queries only misses, and expires null decodes", async () => {
  const cache = YardReadCache.createBodyClassCache({
    maxEntries: 2,
    positiveTtlMs: 60_000,
    missingTtlMs: 5_000,
  });

  const t0 = 1_000_000;

  // Cold miss populates crewCab (positive) and undecoded (null).
  const first = await db.runPromise(readBodyTypes([crewCab, undecoded], { cache, now: t0 }));

  expect(Object.fromEntries(first)).toEqual({
    [crewCab.vin]: "crew",
    [undecoded.vin]: null,
  });

  // Update the DB row for undecoded and crewCab to verify cached hits skip Postgres until TTL expires.
  await db.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE inventory.vin_decode_cache SET data = '{"bodyClass":"Coupe"}' WHERE pattern = 'v2:1C3CCBBBDN:2013'`;
    }),
  );

  const warm = await db.runPromise(readBodyTypes([crewCab, undecoded], { cache, now: t0 + 1_000 }));

  expect(Object.fromEntries(warm)).toEqual({
    [crewCab.vin]: "crew",
    [undecoded.vin]: null,
  });

  // After missingTtlMs expires, undecoded refreshes from DB while positive crewCab stays cached.
  const refreshed = await db.runPromise(
    readBodyTypes([crewCab, undecoded], { cache, now: t0 + 6_000 }),
  );

  expect(Object.fromEntries(refreshed)).toEqual({
    [crewCab.vin]: "crew",
    [undecoded.vin]: "coupe",
  });

  // Restore DB row for other tests in this file.
  await db.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE inventory.vin_decode_cache SET data = NULL WHERE pattern = 'v2:1C3CCBBBDN:2013'`;
    }),
  );
});
