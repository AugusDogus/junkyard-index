import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { Effect, Redacted } from "effect";
import { PgClient } from "@effect/sql-pg";
import { SqlClient } from "effect/sql";
import { userInfo } from "node:os";
import {
  openSourceCensus,
  publishSourceCensus,
  seedSourceCensusBaseline,
  stageSourceCensusPart,
} from "../publication/source.ts";
import { CHESTERFIELD_YARDS } from "@junkyard-index/crawlers/chesterfield-yards";
import { prepareChesterfieldPublication } from "./publication.ts";
import { keepsChesterfieldVin } from "../bristol/owners.ts";
import { sourceQuality } from "../publication/source-policy.ts";

const id = {
  source: "chesterfield",
  day: "2026-12-01",
  runId: "30000000-0000-4000-8000-000000000001",
  closureSha256: "d".repeat(64),
} as const;

const yards = Object.values(CHESTERFIELD_YARDS);

const vehicles = Array.from({ length: 703 }, (_, i) => {
  const yard = yards[i % 3];

  if (!yard) throw new Error("Missing fixture yard.");

  return {
    source: id.source,
    vin: "TEST" + String(i).padStart(13, "0"),
    year: 2012,
    make: "Honda",
    model: "Accord",
    stockNumber: String(i).padStart(12, "0"),
    locationCode: yard.code,
    locationName: yard.name,
    locationCity: yard.city,
    state: "Virginia",
    stateAbbr: "VA",
    lat: yard.lat,
    lng: yard.lng,
    color: null,
    imageUrl: null,
    availableDate: "2026-12-01",
    section: null,
    row: null,
    space: null,
    detailsUrl: null,
    partsUrl: null,
    pricesUrl: null,
    engine: null,
    trim: null,
    transmission: null,
  };
});

const handoff = {
  ...id,
  startedAt: Date.parse(id.day + "T07:00:00Z"),
  yards,
  vehicles,
  presence: [{ vin: "TEST0000000000999", locationCode: "Fort Lee" }],
  observedVins: ["TEST0000000000999"],
  recordsProcessed: 706,
  recordsRejected: 1,
  duplicateVehicles: 2,
};

function prepare(data: typeof handoff, pin?: string) {
  const bytes = new TextEncoder().encode(JSON.stringify(data));
  const publicationSha256 = pin ?? createHash("sha256").update(bytes).digest("hex");

  return prepareChesterfieldPublication({ ...id, publicationSha256 }, bytes);
}

test("stages two verified parts with all three yards, presence-only VINs and native accounting", async () => {
  const { manifest, parts } = await Effect.runPromise(prepare(handoff));
  expect(parts.map((p) => p.vehicles.length)).toEqual([500, 203]);
  expect(parts.flatMap((p) => p.observed)).toContainEqual({
    vin: "TEST0000000000999",
    locationCode: "Fort Lee",
  });
  expect(parts.reduce((sum, p) => sum + p.processed, 0)).toBe(706);
  expect(manifest.expected).toEqual({
    raw: 706,
    processed: 706,
    unique: 703,
    rejected: 1,
    reportedDuplicates: 2,
  });
  const plan = { ...manifest, priorAccepted: 703 };
  expect(sourceQuality(plan, null)).toBeNull();
  expect(sourceQuality({ ...plan, priorAccepted: 1408 }, null)).toContain("floor");
  expect(
    sourceQuality({ ...plan, yards: [{ code: "Richmond", disposition: "accepted" }] }, null),
  ).toContain("Fort Lee");
  expect(keepsChesterfieldVin("vanderhaags")).toBe(true);
  expect(keepsChesterfieldVin("upullitne")).toBe(false);
  expect(keepsChesterfieldVin("utpap")).toBe(false);
});

test("refuses altered bytes, closures, duplicated observations and missing yards", async () => {
  await expect(Effect.runPromise(prepare(handoff, "0".repeat(64)))).rejects.toThrow("digest");
  await expect(Effect.runPromise(prepare({ ...handoff, startedAt: 0 }))).rejects.toThrow("day");
  await expect(Effect.runPromise(prepare({ ...handoff, yards: yards.slice(1) }))).rejects.toThrow(
    "roster",
  );
  const duplicate = vehicles[0];

  if (!duplicate) throw Error("Missing fixture VIN.");
  await expect(
    Effect.runPromise(
      prepare({
        ...handoff,
        presence: [{ vin: duplicate.vin, locationCode: duplicate.locationCode }],
        observedVins: [duplicate.vin],
      }),
    ),
  ).rejects.toThrow("conflicting VIN owner");
});

const socket = process.env.TEST_PG_SOCKET;

test.skipIf(!socket)(
  "publishes all staged Chesterfield yards once and retains presence-only receipts",
  async () => {
    if (!socket || !/^\/tmp\/jyi-postgres\.[A-Za-z0-9]+$/.test(socket))
      throw Error("Use the disposable Postgres test wrapper.");

    const url = Redacted.make(
      "postgresql://" + userInfo().username + "@localhost/postgres?host=" + socket,
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const { manifest, parts } = yield* prepare(handoff);
        yield* sql`INSERT INTO inventory.publication_bootstrap VALUES(true,repeat('b',64),12,0,0,0)`;
        yield* seedSourceCensusBaseline({
          source: id.source,
          runId: "previous",
          publishedAt: handoff.startedAt - 86_400_000,
          accepted: 703,
          sha256: "a".repeat(64),
          yards: [
            { code: "Richmond", accepted: 235 },
            { code: "Fort Lee", accepted: 234 },
            { code: "Southside", accepted: 234 },
          ],
        });
        yield* openSourceCensus({ ...manifest, priorAccepted: 703 });

        for (const part of parts.toReversed()) yield* stageSourceCensusPart(id, part);
        const receipt = yield* publishSourceCensus(id);
        expect(yield* publishSourceCensus(id)).toEqual(receipt);
        expect([receipt.accepted, receipt.observed, receipt.yards]).toEqual([703, 704, 3]);
        expect(
          yield* sql`SELECT location_code, count(*)::int AS n FROM inventory.vehicle WHERE source='chesterfield' GROUP BY location_code ORDER BY location_code`,
        ).toEqual([
          { location_code: "Fort Lee", n: 234 },
          { location_code: "Richmond", n: 235 },
          { location_code: "Southside", n: 234 },
        ]);
        expect(
          yield* sql`SELECT count(*)::int AS n FROM search.vehicle WHERE source='chesterfield'`,
        ).toEqual([{ n: 703 }]);
      }).pipe(Effect.provide(PgClient.layer({ url, maxConnections: 1, prepare: false }))),
    );
  },
  30_000,
);
