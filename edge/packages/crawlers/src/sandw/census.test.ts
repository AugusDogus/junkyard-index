import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { Effect, Result, Schema } from "effect";
import { runSandwCensus } from "./census.ts";
import { parseSandwInventory } from "./report.ts";
import { SANDW_CENSUS_REQUESTS } from "./yard.ts";

const file = new URL(
  "../../../../../src/server/ingestion/sandw-test-fixtures/native.json.gz",
  import.meta.url,
);

const fixture = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      owner: Schema.String,
      scope: Schema.String,
      opening: Schema.String,
      closing: Schema.String,
    }),
  ),
)(gunzipSync(readFileSync(file)).toString("utf8"));

const pages = [fixture.owner, fixture.scope, fixture.opening, fixture.closing, fixture.owner];
const report = parseSandwInventory(fixture.opening);
const encode = (s: string) => new TextEncoder().encode(s);
const unchanged = pages.map(encode);

function replay(responses: readonly Uint8Array[], calls: string[] = [], prior = 624) {
  return runSandwCensus(prior, (url, ordinal) =>
    Effect.sync(() => {
      expect(ordinal).toBe(calls.length);
      calls.push(url);
      const bytes = responses[ordinal];

      if (!bytes) throw new Error("Unexpected S&W request");

      return bytes;
    }),
  );
}

test("matches every field the ordinary connector emitted for the saved Lithonia census", async () => {
  const calls: string[] = [];
  const closed = await Effect.runPromise(replay(unchanged, calls));
  expect(calls).toEqual([...SANDW_CENSUS_REQUESTS]);
  expect(closed.status).toBe("stale");
  expect(closed.lastSyncedAt).toBe("2026-11-02T12:02:06.000Z");
  expect(closed.accounting).toEqual({
    recordsProcessed: 624,
    recordsRejected: 0,
    recordsExcluded: 0,
    duplicateVehicles: 0,
  });
  expect(closed.observedVins).toEqual([]);

  const rows = closed.vehicles
    .toSorted((a, b) => a.vin.localeCompare(b.vin, "en"))
    .map((row) =>
      Object.fromEntries(Object.entries(row).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
    );

  expect(createHash("sha256").update(JSON.stringify(rows)).digest("hex")).toBe(
    "d816d8ef4c2feeded4bf480db15ff08a3552096f4e2f8014b7a1bff835578702",
  );
});

test("closing order may change and only conflicting optional fields are cleared", async () => {
  const closing = {
    ...report,
    vehicles: report.vehicles
      .map((v, i) => (i === 0 ? { ...v, stockNumber: "CHANGED" } : v))
      .reverse(),
  };

  const result = await Effect.runPromise(
    replay(unchanged.with(3, encode("\uFEFF" + JSON.stringify(closing)))),
  );

  const first = result.vehicles[0];
  expect(first?.vin).toBe(report.vehicles[0]?.vin ?? undefined);
  expect(first?.stockNumber).toBeNull();
  expect(first?.row).toBe("27");
});

test("invalid scope, encoding, version, multiplicity or final owner stops at its original response", async () => {
  const cases = [
    { at: 0, bytes: new Uint8Array([0xff]) },
    { at: 1, bytes: encode(fixture.scope.replaceAll("CRUSH", "CHANGED")) },
    { at: 2, bytes: encode(JSON.stringify({ ...report, pagination: { next: 1 } })) },
    { at: 2, bytes: encode(JSON.stringify({ ...report, lastSyncedAt: "2026-02-29T00:00Z" })) },
    { at: 3, bytes: encode(JSON.stringify({ ...report, status: "current" })) },
    { at: 3, bytes: encode(JSON.stringify({ ...report, vehicles: report.vehicles.slice(1) })) },
    { at: 4, bytes: encode(fixture.owner.replaceAll("1826 Lithonia", "2000 Lithonia")) },
  ];

  for (const { at, bytes } of cases) {
    const calls: string[] = [];
    const result = await Effect.runPromise(Effect.result(replay(unchanged.with(at, bytes), calls)));
    expect(Result.isFailure(result)).toBe(true);
    expect(calls).toEqual(SANDW_CENSUS_REQUESTS.slice(0, at + 1));
  }
});

test("enforces the previous accepted population floor", async () => {
  const result = await Effect.runPromise(Effect.result(replay(unchanged, [], 1249)));
  expect(Result.isFailure(result)).toBe(true);
});
