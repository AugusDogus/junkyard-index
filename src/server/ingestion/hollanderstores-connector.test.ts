import { describe, expect, test } from "bun:test";
import { Cause, Effect, Exit, Option } from "effect";
import { validationRejectionKind } from "./ingestion-validation";
import {
  HOLLANDERSTORES_CENSUS_LIFETIME_MS,
  HOLLANDERSTORES_MAX_READ_FAILURE_RATIO,
  HOLLANDERSTORES_OPENING_CIRCUIT_BREAKER,
  streamHollanderstoresInventory,
  type HollanderstoresStreamResult,
} from "./hollanderstores-connector";
import { ProviderRefusedDeferred } from "./provider-chunk-clock";
import { ProviderFailure } from "./provider-failure";
import {
  hollanderstoresSeed,
  HollanderstoresProviderError,
} from "./hollanderstores-client";
import {
  hollanderstoresMissing,
  HollanderstoresCursor,
} from "./hollanderstores-cursor";
import { parseHollanderstoresPage } from "./hollanderstores-parser";
import { hollanderstoresSnapshot } from "./hollanderstores-snapshot";
import {
  HOLLANDERSTORES_YARDS,
  type HollanderstoresYard,
} from "./hollanderstores-yard-metadata";
import { hollanderstoresVin } from "./hollanderstores-vin";
import { hollanderstoresSeedDecode as decode } from "./hollanderstores-connector-test-support";

import {
  hollanderstoresExpected as expected,
  hollanderstoresFixture as fixture,
  hollanderstoresFixturePages as pages,
} from "./hollanderstores-test-fixtures";

describe("Hollander Stores saved complete census", () => {
  test("qualifies every separate yard, rejecting VIN errors and retaining published conflicting makes", () => {
    const value = hollanderstoresSnapshot(pages(), hollanderstoresSeed);
    expect(value.errors).toEqual([]);
    expect(value.perYard).toEqual(expected.perYard);
    expect(value.vehicles).toHaveLength(expected.count);
    expect(
      value.vehicles.find((row) => row.vin === "5GTEN13E788122266")?.make,
    ).toBe("AMC");
    expect(
      value.warnings.some((message) => message.includes("NHTSA HUMMER")),
    ).toBe(true);
    expect(
      value.warnings.some((message) => message.includes("NHTSA DODGE")),
    ).toBe(true);
    expect(value.warnings.some((message) => message.includes("ALFA"))).toBe(
      false,
    );
    expect(value.observedVins).toHaveLength(expected.observedVins.length);
  }, 30_000);
  test("rejects failed make lookups without inventing a make and guards each yard", () => {
    const yards = [HOLLANDERSTORES_YARDS[0], HOLLANDERSTORES_YARDS[2]];
    const leblancPage = parseHollanderstoresPage(fixture("leblancsauto"), 0);
    const standardPage = parseHollanderstoresPage(fixture("standardauto"), 2);
    const previousCount = (leblancPage.total + standardPage.total) * 3;
    const snapshot = (
      standard: typeof standardPage,
      decoded = hollanderstoresSeed,
      previous: number | null = null,
      preserved?: ReadonlySet<string>,
    ) =>
      hollanderstoresSnapshot(
        [leblancPage, standard],
        decoded,
        previous,
        preserved,
        yards,
      );
    const value = snapshot(standardPage, {});
    expect(value.errors).toEqual([]);
    const leblanc = value.rejectedYards.find(
      (yard) => yard.code === "leblancsauto",
    );
    expect(leblanc?.reason).toContain(
      "LeBlanc's Auto rejection ratio exceeds 10%",
    );
    expect(leblanc?.reason).toContain("previously published inventory");
    expect(
      value.vehicles.some((vehicle) => vehicle.locationCode === "leblancsauto"),
    ).toBe(false);
    const standard = structuredClone(standardPage);
    const row = standard.rows.find(
      (row) => row.make !== null && hollanderstoresVin(row.vin),
    );
    if (!row) throw new Error("Expected a valid Standard fixture row");
    row.vin = "5J8TB4H35DL015047";
    expect(snapshot(standard).perYard[1]?.rejected).toBe(7);
    const failing = structuredClone(standardPage);
    const valid = failing.rows
      .filter((row) => hollanderstoresVin(row.vin))
      .slice(0, 3);
    for (const row of valid) row.vin = row.vin.slice(0, 16);
    const standardRejected = snapshot(failing);
    expect(standardRejected.errors).toEqual([]);
    expect(standardRejected.rejectedYards.map((yard) => yard.code)).toEqual([
      "standardauto",
    ]);
    expect(standardRejected.rejectedYards[0]?.reason).toContain(
      "Standard Used Auto Parts & Wrecking rejection ratio exceeds 10%",
    );
    // Its rows are read but excluded, so they cannot look like duplicates.
    expect(standardRejected.accounting.recordsExcluded).toBe(
      failing.rows.length,
    );
    expect(
      standardRejected.vehicles.some(
        (vehicle) => vehicle.locationCode === "standardauto",
      ),
    ).toBe(false);
    expect(
      standardRejected.vehicles.some(
        (vehicle) => vehicle.locationCode === "leblancsauto",
      ),
    ).toBe(true);
    expect(
      snapshot(standardPage, hollanderstoresSeed, previousCount).errors,
    ).toContain(
      "Hollander Stores inventory fell below the previous-run 50% drift limit",
    );
    // A whole-source count cannot bound a census that preserves a yard;
    // shared validation compares the publishing yards' live inventory.
    expect(
      snapshot(
        standardPage,
        hollanderstoresSeed,
        previousCount,
        new Set(["standardauto"]),
      ).errors,
    ).toEqual([]);
    expect(
      snapshot(failing, hollanderstoresSeed, previousCount).errors,
    ).toEqual([]);
  });
  test("rejects count loss, truncation, foreign tenant links and yard substitution", () => {
    const raw = fixture("standardauto");
    for (const changed of [
      raw.replace("Showing 85", "Showing 86"),
      raw.slice(0, -100),
      raw.replace(
        "/VehicleDealerShowParts/2329/",
        "/VehicleDealerShowParts/4573/",
      ),
      raw.replace("Standard Auto Parts</a>", "Other Yard</a>"),
    ])
      expect(() => parseHollanderstoresPage(changed, 2)).toThrow();
  });
  test("conflicting duplicate identities are rejects and preserve presence", () => {
    const input = pages();
    const row = input[0]?.rows[0];
    const other = input[1]?.rows[0];
    if (!row || !other) throw new Error("Expected fixture rows");
    other.vin = row.vin;
    const value = hollanderstoresSnapshot(input, hollanderstoresSeed);
    expect(value.vehicles.some((vehicle) => vehicle.vin === row.vin)).toBe(
      false,
    );
    expect(value.observedVins).toContain(row.vin);
  });
  test("VIN check digit is provider scoped", () => {
    expect(hollanderstoresVin("5J8TB4H35DL015046")).toBe("5J8TB4H35DL015046");
    expect(hollanderstoresVin("NM0LS6ANLCT101712")).toBeNull();
    expect(hollanderstoresVin("1FMCU9GX3GUA5743")).toBeNull();
    expect(hollanderstoresVin("5J8TB4H35DL015047")).toBeNull();
  });
  test("closing drift preserves only its yard, a census with no publishing yard fails, and corrupt checkpoints cannot emit", async () => {
    let requests = 0,
      emitted = false;
    const response = (yard: HollanderstoresYard) => {
      // Standard's saved stock A18031 retains the field-drift proof. The other
      // yards need only matching opening/closing bodies and cursor membership.
      if (yard.code === "standardauto") return fixture(yard.code);
      return `<html><body><a class="hpdcLogo">${yard.logo.replaceAll("&", "&amp;")}</a>
          <p>Showing 1 Vehicles in Inventory</p><div class="individualPartHolder">
          <span>&#39;13 ACURA RDX</span><li>VIN 5J8TB4H35DL015046</li><li>Stock# offline</li>
          <a href="/VehicleDealerShowParts/${yard.tenant}/1">View Parts</a></div></body></html>`;
    };
    const readPage = (yard: HollanderstoresYard) =>
      Effect.sync(() => {
        requests++;
        return response(yard);
      });
    const run = streamHollanderstoresInventory({
      maxPages: 8,
      decodeBatch: decode,
      onBatch: () =>
        Effect.sync(() => {
          emitted = true;
        }),
      readPage,
    });
    let first = await Effect.runPromise(run);
    while (first.cursor.phase !== "closing") {
      const remaining =
        first.cursor.phase === "opening"
          ? HOLLANDERSTORES_YARDS.length - first.cursor.pages.length
          : Math.ceil(
              (hollanderstoresMissing(first.cursor).length -
                Object.keys(first.cursor.decoded).length) /
                50,
            );
      first = await Effect.runPromise(
        streamHollanderstoresInventory({
          startCursor: first.cursor,
          maxPages: Math.min(8, remaining),
          decodeBatch: decode,
          readPage,
          onBatch: () => Effect.die("No inventory before closing"),
        }),
      );
    }
    const checked = HollanderstoresCursor.parse(first.cursor);
    expect(() =>
      HollanderstoresCursor.parse({ ...checked, requests: 99 }),
    ).toThrow();
    // Standard's closing census drifts, so it is preserved, and the closing
    // census goes on through the remaining yards. The one-card yards miss
    // their floors, so no yard publishes and the source fails unemitted.
    let cursor: HollanderstoresCursor = first.cursor;
    let closingReads = 0;
    for (;;) {
      const exit: Exit.Exit<HollanderstoresStreamResult, unknown> =
        await Effect.runPromiseExit(
          streamHollanderstoresInventory({
            startCursor: cursor,
            maxPages: 8,
            decodeBatch: decode,
            onBatch: () =>
              Effect.sync(() => {
                emitted = true;
              }),
            readPage: (yard) =>
              Effect.sync(() => {
                closingReads++;
                return response(yard).replace("A18031", "OTHER");
              }),
          }),
        );
      if (Exit.isSuccess(exit)) {
        expect(exit.value.status).toBe("paused");
        cursor = exit.value.cursor;
        continue;
      }
      const error = Cause.failureOption(exit.cause);
      if (Option.isNone(error)) throw new Error("Expected a rejection");
      expect(validationRejectionKind(error.value)).toBe("deterministic");
      expect(String(error.value)).toContain("every yard");
      expect(String(error.value)).toContain(
        "standardauto closing census changed surviving vehicle fields",
      );
      break;
    }
    expect(emitted).toBe(false);
    expect(requests).toBe(HOLLANDERSTORES_YARDS.length);
    expect(closingReads).toBe(HOLLANDERSTORES_YARDS.length);
  }, 600_000);
  test("provider failures never release partial inventory and fail closed when all yards fail", async () => {
    let emitted = false;
    const singleFailure = await Effect.runPromise(
      streamHollanderstoresInventory({
        decodeBatch: decode,
        onBatch: () =>
          Effect.sync(() => {
            emitted = true;
          }),
        readPage: () =>
          Effect.fail(
            new HollanderstoresProviderError({
              operation: "test",
              cause: "blocked",
            }),
          ),
      }),
    );
    // A single opening failure isolates that yard without emitting anything.
    expect(singleFailure.status).toBe("paused");
    expect(singleFailure.count).toBe(0);
    expect(singleFailure.cursor.preserved?.map((yard) => yard.code)).toEqual([
      HOLLANDERSTORES_YARDS[0].code,
    ]);
    expect(emitted).toBe(false);

    // Consecutive initial opening failures trip the opening circuit breaker
    // and fail closed with zero published vehicles.
    let readCalls = 0;
    const allFailed = await Effect.runPromise(
      streamHollanderstoresInventory({
        maxPages: 8,
        decodeBatch: decode,
        onBatch: () =>
          Effect.sync(() => {
            emitted = true;
          }),
        readPage: () =>
          Effect.sync(() => {
            readCalls++;
          }).pipe(
            Effect.andThen(
              Effect.fail(
                new HollanderstoresProviderError({
                  operation: "test",
                  cause: "blocked",
                }),
              ),
            ),
          ),
      }),
    );
    expect(allFailed.status).toBe("failed");
    expect(allFailed.count).toBe(0);
    expect(allFailed.errors[0]).toContain("opening circuit breaker tripped");
    expect(emitted).toBe(false);
    expect(readCalls).toBeLessThanOrEqual(8);

    // Invalid decoder values must stop inside a chunk, before another request.
    // Each yard needs one saved row to validate the cursor, not the full census.
    const minimal = HOLLANDERSTORES_YARDS.map((yard) => ({
      yard: yard.code,
      total: 1,
      rows: [
        {
          displayYear: "'13",
          make: null,
          model: "RDX",
          stock: "offline",
          vin: "5J8TB4H35DL015046",
          url: `${yard.websiteUrl}VehicleDealerShowParts/${yard.tenant}/1`,
        },
      ],
    }));
    const { checksum, ...initial } = HollanderstoresCursor.initial();
    expect(checksum).toBeString();
    const decoding = HollanderstoresCursor.checkpoint({
      ...initial,
      phase: "decoding",
      startedAt: Date.now(),
      pages: minimal,
      requests: minimal.length,
    });
    for (const make of ["", " ", "x".repeat(101)]) {
      let decodes = 0;
      const invalid = await Effect.runPromiseExit(
        streamHollanderstoresInventory({
          startCursor: decoding,
          maxPages: 8,
          decodeBatch: (vins) => {
            decodes++;
            return Effect.succeed(
              Object.fromEntries(vins.map((vin) => [vin, make])),
            );
          },
          readPage: () =>
            Effect.die("Invalid decoding must stop before closing"),
          onBatch: () => Effect.die("Invalid decoding cannot publish"),
        }),
      );
      expect(invalid._tag).toBe("Failure");
      expect(decodes).toBe(1);
    }
  });
});

test("a census keeps advancing at 7.5 hours and expires past eight hours", async () => {
  const minimal = HOLLANDERSTORES_YARDS.map((yard) => ({
    yard: yard.code,
    total: 1,
    rows: [
      {
        displayYear: "'13",
        make: null,
        model: "RDX",
        stock: "offline",
        vin: "5J8TB4H35DL015046",
        url: `${yard.websiteUrl}VehicleDealerShowParts/${yard.tenant}/1`,
      },
    ],
  }));
  const { checksum, ...initial } = HollanderstoresCursor.initial();
  expect(checksum).toBeString();
  const decodingSince = (age: number) =>
    HollanderstoresCursor.checkpoint({
      ...initial,
      phase: "decoding",
      startedAt: Date.now() - age,
      pages: minimal,
      requests: minimal.length,
    });
  const run = (age: number) => {
    let decodes = 0;
    return Effect.runPromiseExit(
      streamHollanderstoresInventory({
        startCursor: decodingSince(age),
        maxPages: 1,
        decodeBatch: (vins) => {
          decodes++;
          return Effect.succeed(
            Object.fromEntries(vins.map((vin) => [vin, "ACURA"])),
          );
        },
        readPage: () => Effect.die("One decode operation needs no request"),
        onBatch: () => Effect.die("A decoding census cannot publish"),
      }),
    ).then((exit) => ({ exit, decodes }));
  };

  expect(HOLLANDERSTORES_CENSUS_LIFETIME_MS).toBe(8 * 60 * 60 * 1000);
  const late = await run(7.5 * 60 * 60 * 1000);
  expect(late.exit._tag).toBe("Success");
  expect(late.decodes).toBe(1);

  const expired = await run(HOLLANDERSTORES_CENSUS_LIFETIME_MS + 60_000);
  expect(expired.exit._tag).toBe("Failure");
  if (Exit.isFailure(expired.exit))
    expect(Cause.pretty(expired.exit.cause)).toContain(
      "Eight-hour census lifetime expired",
    );
  expect(expired.decodes).toBe(0);
});

test("missing-make lookups use normalized VINs for decoding and row assessment", () => {
  const modified = pages();
  const row = modified[0]?.rows.find(
    (row) => row.make === null && hollanderstoresVin(row.vin),
  );
  if (!row) throw new Error("Missing valid blank-make fixture row");
  const normalized = row.vin.toUpperCase();
  row.vin = row.vin.toLowerCase();
  expect(hollanderstoresMissing({ pages: modified })).toContain(normalized);
  expect(hollanderstoresMissing({ pages: modified })).not.toContain(row.vin);
  const snapshot = hollanderstoresSnapshot(modified, hollanderstoresSeed);
  expect(snapshot.vehicles.some((v) => v.vin === normalized)).toBe(true);
  expect(snapshot.errors).toEqual([]);
});
test.each([
  ["ASTON MARTIN DB9", "ASTON MARTIN", "DB9"],
  ["ROLLS ROYCE PHANTOM", "ROLLS ROYCE", "PHANTOM"],
  ["LAND ROVER DISCOVERY", "LAND ROVER", "DISCOVERY"],
])("matches the complete known make prefix in %s", (heading, make, model) => {
  const raw = fixture("leblancsauto").replace("AMERICAN MOTORS H3", heading);
  const row = parseHollanderstoresPage(raw, 0).rows.find(
    (r) => r.vin === "5GTEN13E788122266",
  );
  expect(row).toMatchObject({ make, model });
});
test("unknown native make prefixes reject one row without publishing a guessed make", () => {
  const modified = pages();
  modified[0] = parseHollanderstoresPage(
    fixture("leblancsauto").replace(
      "AMERICAN MOTORS H3",
      "UNLISTED BRAND MODEL",
    ),
    0,
  );
  const snapshot = hollanderstoresSnapshot(modified, hollanderstoresSeed);
  expect(snapshot.vehicles.some((r) => r.vin === "5GTEN13E788122266")).toBe(
    false,
  );
  expect(snapshot.accounting.recordsRejected).toBe(
    expected.perYard.reduce((sum, yard) => sum + yard.rejected, 0) + 1,
  );
  expect(snapshot.errors).toEqual([]);
});
test("multi-page decoding chunks stop cleanly at the closing phase boundary", async () => {
  const { checksum, ...initial } = HollanderstoresCursor.initial(null);
  expect(checksum).toBeString();
  const validVins: string[] = [];
  for (let n = 100000; validVins.length < 75; n++) {
    for (const cd of ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "X"]) {
      const candidate = `5J8TB4H3${cd}DL${String(n)}`;
      if (hollanderstoresVin(candidate)) {
        validVins.push(candidate);
        break;
      }
    }
  }
  const minimalPages = HOLLANDERSTORES_YARDS.map((yard, yardIdx) => ({
    yard: yard.code,
    total: yardIdx === 0 ? validVins.length : 1,
    rows:
      yardIdx === 0
        ? validVins.map((vin, i) => ({
            displayYear: "'13",
            make: null,
            model: "RDX",
            stock: `s${i + 1}`,
            vin,
            url: `${yard.websiteUrl}VehicleDealerShowParts/${yard.tenant}/${i + 1}`,
          }))
        : [
            {
              displayYear: "'13",
              make: "ACURA",
              model: "RDX",
              stock: "s1",
              vin: "5J8TB4H35DL015046",
              url: `${yard.websiteUrl}VehicleDealerShowParts/${yard.tenant}/1`,
            },
          ],
  }));
  const start = HollanderstoresCursor.checkpoint({
    ...initial,
    phase: "decoding",
    startedAt: Date.now() - 10_000,
    pages: minimalPages,
    requests: minimalPages.length,
  });
  let decodeCalls = 0;
  const result = await Effect.runPromise(
    streamHollanderstoresInventory({
      startCursor: start,
      maxPages: 8,
      decodeBatch: (vins) =>
        Effect.sync(() => {
          decodeCalls++;
          return Object.fromEntries(vins.map((vin) => [vin, "ACURA"]));
        }),
      readPage: () =>
        Effect.die("Decoding chunk must not spill into closing fetches"),
      onBatch: () => Effect.die("Decoding chunk cannot publish"),
    }),
  );
  expect(result.status).toBe("paused");
  expect(result.cursor.phase).toBe("closing");
  expect(result.pagesProcessed).toBe(2);
  expect(decodeCalls).toBe(2);
});

test("isolates single-yard opening failures (HTTP 500, 503, 403, parse) while publishing healthy siblings with zero data loss", async () => {
  const lastYard = HOLLANDERSTORES_YARDS.at(-1);
  if (!lastYard) throw new Error("Missing last Hollander yard");
  const failedCodes = new Set<string>([
    HOLLANDERSTORES_YARDS[0].code, // leblancsauto: HTTP 500
    HOLLANDERSTORES_YARDS[2].code, // standardauto: HTTP 503 ProviderRefusedDeferred
    HOLLANDERSTORES_YARDS[5].code, // piperautoparts: malformed/parse error
    lastYard.code, // riteway (last yard): HTTP 403
  ]);
  const openingReads = new Map<string, number>();
  const closingReads = new Map<string, number>();
  const batches: Array<readonly { readonly locationCode: string }[]> = [];
  const emittedYards: HollanderstoresYard[][] = [];
  let cursor: HollanderstoresCursor = HollanderstoresCursor.initial();

  while (cursor.phase !== "complete") {
    const result = await Effect.runPromise(
      streamHollanderstoresInventory({
        startCursor: cursor,
        maxPages: 8,
        decodeBatch: decode,
        onYards: (yards) =>
          Effect.sync(() => {
            emittedYards.push(yards);
          }),
        onBatch: (vehicles) =>
          Effect.sync(() => {
            batches.push(vehicles);
          }),
        readPage: (yard, _page, phase) => {
          const tracker = phase === "opening" ? openingReads : closingReads;
          tracker.set(yard.code, (tracker.get(yard.code) ?? 0) + 1);
          if (phase === "opening") {
            if (yard.code === HOLLANDERSTORES_YARDS[0].code) {
              return Effect.fail(
                new HollanderstoresProviderError({
                  operation: yard.websiteUrl + "VehicleDealerSearch",
                  cause: "Expected complete HTTP 200 text/html; received 500",
                }),
              );
            }
            if (yard.code === HOLLANDERSTORES_YARDS[2].code) {
              return Effect.fail(
                new ProviderRefusedDeferred({
                  failure: new ProviderFailure({
                    context: `Hollander Stores ${yard.websiteUrl}VehicleDealerSearch`,
                    fault: {
                      kind: "origin-unavailable",
                      status: 503,
                      retryAfterMs: null,
                    },
                  }),
                  cooldown: {
                    delayMs: 300_000,
                    doubling: true,
                    limitMs: 3_600_000,
                  },
                }),
              );
            }
            if (yard.code === HOLLANDERSTORES_YARDS[5].code) {
              return Effect.succeed(
                fixture(yard.code).replace(
                  `${yard.logo}</a>`,
                  "Wrong Yard Logo</a>",
                ),
              );
            }
            if (yard.code === lastYard.code) {
              return Effect.fail(
                new HollanderstoresProviderError({
                  operation: yard.websiteUrl + "VehicleDealerSearch",
                  cause: "Expected complete HTTP 200 text/html; received 403",
                }),
              );
            }
          }
          return Effect.succeed(
            fixture(yard.code + (phase === "closing" ? "-closing" : "")),
          );
        },
      }),
    );
    expect(result.status).not.toBe("failed");
    const previousPhase = cursor.phase;
    const nextCursor = result.cursor;
    cursor =
      nextCursor.phase !== previousPhase
        ? HollanderstoresCursor.fromWire(
            HollanderstoresCursor.serialize(nextCursor),
          )
        : nextCursor;
    if (result.status === "paused") {
      expect(batches).toHaveLength(0);
      expect(emittedYards).toHaveLength(0);
    }
  }

  // Opening-failed yards are never re-read during closing.
  for (const code of failedCodes) {
    expect(openingReads.get(code)).toBe(1);
    expect(closingReads.get(code)).toBeUndefined();
  }
  expect(closingReads.size).toBe(
    HOLLANDERSTORES_YARDS.length - failedCodes.size,
  );

  // Healthy siblings publish cleanly; failed yards are omitted from onYards and onBatch.
  expect(emittedYards).toHaveLength(1);
  const publishedYardCodes = emittedYards[0]?.map((yard) => yard.code) ?? [];
  expect(publishedYardCodes).toHaveLength(
    HOLLANDERSTORES_YARDS.length - failedCodes.size,
  );
  for (const code of failedCodes) {
    expect(publishedYardCodes).not.toContain(code);
  }
  const expectedSnapshot = hollanderstoresSnapshot(
    pages(),
    hollanderstoresSeed,
    null,
    failedCodes,
  );
  expect(expectedSnapshot.errors).toEqual([]);
  expect(batches).toHaveLength(1);
  expect(batches[0]).toHaveLength(expectedSnapshot.vehicles.length);
  for (const code of failedCodes) {
    expect(batches[0]?.some((vehicle) => vehicle.locationCode === code)).toBe(
      false,
    );
  }

  // Failed yards are recorded in yard order with their opening read failure reasons.
  expect(cursor.preserved?.map((entry) => entry.code)).toEqual(
    HOLLANDERSTORES_YARDS.filter((yard) => failedCodes.has(yard.code)).map(
      (yard) => yard.code,
    ),
  );
  expect(cursor.preserved?.[0]?.reason).toContain("opening read failed");
  expect(cursor.preserved?.[0]?.reason).toContain("received 500");
  expect(cursor.preserved?.[1]?.reason).toContain("opening read failed");
  expect(cursor.preserved?.[1]?.reason).toContain("503");
  expect(cursor.preserved?.[2]?.reason).toContain("opening read failed");
  expect(cursor.preserved?.[3]?.reason).toContain("opening read failed");
  expect(cursor.preserved?.[3]?.reason).toContain("received 403");
}, 600_000);

test("isolates a single-yard closing read failure while publishing healthy siblings", async () => {
  const failingYard = HOLLANDERSTORES_YARDS[1];
  const opening = pages();
  const needed = hollanderstoresMissing({ pages: opening });
  const { checksum, ...initial } = HollanderstoresCursor.initial();
  expect(checksum).toBeString();
  let cursor = HollanderstoresCursor.checkpoint({
    ...initial,
    phase: "closing",
    closed: 0,
    startedAt: Date.now(),
    pages: opening,
    decoded: Object.fromEntries(
      needed.map((vin) => [vin, hollanderstoresSeed[vin] ?? null]),
    ),
    requests: opening.length + Math.ceil(needed.length / 50),
  });
  const emittedYards: HollanderstoresYard[][] = [];
  const batches: Array<readonly { readonly locationCode: string }[]> = [];
  while (cursor.phase !== "complete") {
    const result = await Effect.runPromise(
      streamHollanderstoresInventory({
        startCursor: cursor,
        maxPages: 8,
        decodeBatch: () => Effect.die("Opening VINs already decoded"),
        onYards: (yards) =>
          Effect.sync(() => {
            emittedYards.push(yards);
          }),
        onBatch: (vehicles) =>
          Effect.sync(() => {
            batches.push(vehicles);
          }),
        readPage: (yard) =>
          yard.code === failingYard.code
            ? Effect.fail(
                new HollanderstoresProviderError({
                  operation: yard.websiteUrl + "VehicleDealerSearch",
                  cause:
                    "Combined transport/body deadline exceeded 120 seconds",
                }),
              )
            : Effect.succeed(fixture(yard.code + "-closing")),
      }),
    );
    expect(result.status).not.toBe("failed");
    cursor = result.cursor;
  }
  expect(emittedYards[0]?.map((yard) => yard.code)).not.toContain(
    failingYard.code,
  );
  expect(emittedYards[0]).toHaveLength(HOLLANDERSTORES_YARDS.length - 1);
  expect(
    batches.flat().some((vehicle) => vehicle.locationCode === failingYard.code),
  ).toBe(false);
  expect(cursor.preserved?.map((entry) => entry.code)).toEqual([
    failingYard.code,
  ]);
  expect(cursor.preserved?.[0]?.reason).toContain("closing read failed");
  expect(cursor.preserved?.[0]?.reason).toContain("120 seconds");
}, 300_000);

test("fails closed with zero published when systemic read failures exceed threshold after a healthy first yard", async () => {
  const threshold = Math.floor(
    HOLLANDERSTORES_YARDS.length * HOLLANDERSTORES_MAX_READ_FAILURE_RATIO,
  );
  const minimalCard = (yard: HollanderstoresYard) =>
    `<html><body><a class="hpdcLogo">${yard.logo.replaceAll("&", "&amp;")}</a>` +
    `<p>Showing 1 Vehicles in Inventory</p><div class="individualPartHolder">` +
    `<span>&#39;13 ACURA RDX</span><li>VIN 5J8TB4H35DL015046</li><li>Stock# s1</li>` +
    `<a href="/VehicleDealerShowParts/${yard.tenant}/1">View Parts</a></div></body></html>`;
  let cursor = HollanderstoresCursor.initial();
  let emitted = false;
  let finalStatus: HollanderstoresStreamResult | undefined;
  for (let step = 0; step < 30; step++) {
    const result = await Effect.runPromise(
      streamHollanderstoresInventory({
        startCursor: cursor,
        maxPages: 8,
        decodeBatch: decode,
        onBatch: () =>
          Effect.sync(() => {
            emitted = true;
          }),
        readPage: (yard) =>
          yard.code === HOLLANDERSTORES_YARDS[0].code
            ? Effect.succeed(minimalCard(yard))
            : Effect.fail(
                new HollanderstoresProviderError({
                  operation: yard.websiteUrl + "VehicleDealerSearch",
                  cause: "Expected complete HTTP 200 text/html; received 500",
                }),
              ),
      }),
    );
    cursor = result.cursor;
    if (result.status !== "paused") {
      finalStatus = result;
      break;
    }
  }
  expect(HOLLANDERSTORES_OPENING_CIRCUIT_BREAKER).toBe(5);
  expect(finalStatus?.status).toBe("failed");
  expect(finalStatus?.count).toBe(0);
  expect(finalStatus?.errors[0]).toContain("systemic outage threshold");
  expect(finalStatus?.errors[0]).toContain(`${threshold + 1} of`);
  expect(emitted).toBe(false);
});

test("HTTP 429 rate-limit deferral still defers the chunk instead of preserving the yard", async () => {
  const rateLimit = new ProviderRefusedDeferred({
    failure: new ProviderFailure({
      context:
        "Hollander Stores https://blvdautoparts.hollanderstores.com/VehicleDealerSearch",
      fault: { kind: "rate-limited", status: 429, retryAfterMs: 60_000 },
    }),
    cooldown: { delayMs: 300_000, doubling: true, limitMs: 3_600_000 },
  });
  const firstYardDeferred = await Effect.runPromise(
    Effect.either(
      streamHollanderstoresInventory({
        maxPages: 4,
        decodeBatch: decode,
        onBatch: () => Effect.die("Deferred run cannot publish"),
        readPage: () => Effect.fail(rateLimit),
      }),
    ),
  );
  expect(firstYardDeferred._tag).toBe("Left");
  if (firstYardDeferred._tag === "Left") {
    expect(firstYardDeferred.left).toBeInstanceOf(ProviderRefusedDeferred);
  }

  const secondYardPaused = await Effect.runPromise(
    streamHollanderstoresInventory({
      maxPages: 4,
      decodeBatch: decode,
      onBatch: () => Effect.die("Paused run cannot publish"),
      readPage: (yard) =>
        yard.code === HOLLANDERSTORES_YARDS[1].code
          ? Effect.fail(rateLimit)
          : Effect.succeed(fixture(yard.code)),
    }),
  );
  expect(secondYardPaused.status).toBe("paused");
  expect(secondYardPaused.pagesProcessed).toBe(1);
  expect(secondYardPaused.cursor.pages.map((p) => p.yard)).toEqual([
    HOLLANDERSTORES_YARDS[0].code,
  ]);
  expect(secondYardPaused.cursor.preserved).toBeUndefined();
});
