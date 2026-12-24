import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { IngestionSnapshotStore } from "./ingestion-snapshot-store";
import { UrgiisCensus, URGIIS_DAY_MS as DAY } from "./urgiis-census";
import { UrgiisCursor } from "./urgiis-cursor";
import { UrgiisRunCursor } from "./urgiis-run-cursor";
import {
  crawlFixtures,
  fixtureTenant,
  FIXTURE_CENSUS_REQUESTS,
  isModelRead,
} from "./urgiis-tenant-test-fixtures";
import type { UrgiisTenant } from "./urgiis-tenant";
import inFlight from "./urgiis-test-fixtures/in-flight-census-v2.json";
import savedCensus from "./urgiis-test-fixtures/accepted-census-v2.json";

// `accepted-census-v2.json` is the terminal cursor and census Blob of a run
// over alpha and beta, written by the code before per-tenant reuse (dcbb79f5).
// `in-flight-census-v2.json` is an unfinished run of the same code over alpha,
// beta, gamma and delta: alpha accepted, beta stopped between model pages.
const start = Date.UTC(2026, 10, 16);
const alpha = fixtureTenant("alpha");
const beta = fixtureTenant("beta");
const gamma = fixtureTenant("gamma");

async function crawl(
  tenants: readonly UrgiisTenant[],
  options: { previous?: object; census?: unknown; now?: number } = {},
) {
  const store = IngestionSnapshotStore.memory();
  const statePath = await store.putCheckpointState({
    runId: "old",
    source: "urgiis",
    state: options.census ?? savedCensus.census,
  });
  const result = await crawlFixtures({
    tenants,
    store,
    now: options.now ?? start + 3600_000,
    previous: { ...savedCensus.cursor, statePath, ...options.previous },
  });
  const requests = (tenant: UrgiisTenant) =>
    result.reads.filter((url) => url.startsWith(tenant.origin + "/"));
  const state = z
    .object({ tenants: z.array(z.object({ code: z.string() })) })
    .parse((await store.load(result.cursor.statePath ?? "")).checkpointState);
  return {
    ...result,
    requests,
    models: (tenant: UrgiisTenant) => requests(tenant).filter(isModelRead),
    census: state.tenants.map((t) => t.code).sort(),
  };
}

/** A census captured outside production for a yard before it is added. */
async function captured(tenant: UrgiisTenant, now: number) {
  const store = IngestionSnapshotStore.memory();
  const { cursor } = await crawlFixtures({ tenants: [tenant], store, now });
  if (!cursor.statePath || !cursor.stateHash)
    throw new Error("The capture has no accepted census");
  const state = (await store.load(cursor.statePath)).checkpointState;
  return { state, stateHash: cursor.stateHash };
}

describe("a captured census for a new tenant", () => {
  const seeded = async (
    capture: { state: unknown; stateHash: string },
    tenant = gamma,
    now = start + 3600_000,
  ) => {
    const store = IngestionSnapshotStore.memory();
    const statePath = await store.putCheckpointState({
      runId: "old",
      source: "urgiis",
      state: savedCensus.census,
    });
    const path = await store.putCheckpointState({
      runId: "seed",
      source: "urgiis",
      state: capture.state,
    });
    const result = await crawlFixtures({
      tenants: tenant === beta ? [alpha, beta] : [alpha, beta, tenant],
      store,
      now,
      previous: { ...savedCensus.cursor, statePath },
      seeds: new Map([[tenant.code, { path, stateHash: capture.stateHash }]]),
    });
    return { ...result, models: result.reads.filter(isModelRead) };
  };

  test("starts its first run incrementally and publishes through the usual closing checks", async () => {
    const result = await seeded(await captured(gamma, start));
    expect(result.cursor.runKind).toBe("incremental");
    expect(result.models).toEqual([]);
    // Owner, makes, arrivals and menu, then owner, makes and menu again.
    expect(
      result.reads.filter((url) => url.startsWith(gamma.origin)),
    ).toHaveLength(FIXTURE_CENSUS_REQUESTS - 4);
    expect(result.vehicles).toHaveLength(12);
    expect(result.warnings.join(" ")).toContain(
      "gamma starts from its captured census",
    );
  });

  test("is refused when its checksum, qualification or date does not match", async () => {
    const capture = await captured(gamma, start);
    for (const [seed, tenant] of [
      [{ ...capture, stateHash: "00000000" }, gamma],
      [capture, { ...gamma, requestTimeoutMs: 90_000 }],
      [await captured(gamma, start + DAY), gamma],
      [await captured(beta, start), gamma],
    ] as const) {
      const result = await seeded(seed, tenant);
      expect(result.cursor.runKind).toBe("recovery");
      expect(result.models).toHaveLength(4);
      expect(result.models.every((url) => url.startsWith(gamma.origin))).toBe(
        true,
      );
      expect(result.warnings.join(" ")).toContain("gamma's captured census");
    }
  });

  test("ages out like production evidence", async () => {
    const result = await seeded(
      await captured(gamma, start),
      gamma,
      start + 6 * DAY,
    );
    expect(result.cursor.runKind).toBe("recovery");
    expect(result.models).toHaveLength(12);
  });

  test("replaces an older accepted entry and never a newer one", async () => {
    // A blocked first run saves its seed in the accepted census, so a later
    // capture has to win over it. Every page of a capture is dated at its start.
    const later = await captured(beta, start + 3 * DAY);
    const newer = await seeded(later, beta, start + 3 * DAY + 3600_000);
    expect(newer.models.some((url) => url.startsWith(beta.origin))).toBe(false);
    expect(newer.warnings.join(" ")).toContain(
      "beta starts from its captured census",
    );
    const older = await seeded(await captured(beta, start - DAY), beta);
    expect(older.models).toEqual([]);
    expect(older.warnings.join(" ")).not.toContain("captured census");
  });

  test("a refused capture leaves the accepted entry in use", async () => {
    const result = await seeded({ state: null, stateHash: "unused" }, beta);
    expect(result.models).toEqual([]);
    expect(result.warnings.join(" ")).toContain("keeping its accepted census");
  });
});

describe("a changed tenant list", () => {
  test("an old-format census seeds an unchanged tenant list", async () => {
    const result = await crawl([alpha, beta]);
    expect(result.cursor.runKind).toBe("incremental");
    expect(result.reads.filter(isModelRead)).toEqual([]);
    expect(result.vehicles).toHaveLength(8);
  });

  test("an added tenant is read in full while the others keep their census", async () => {
    for (const tenants of [
      [alpha, beta, gamma],
      [gamma, alpha, beta],
    ]) {
      const result = await crawl(tenants);
      expect(result.models(alpha)).toEqual([]);
      expect(result.models(beta)).toEqual([]);
      expect(result.requests(gamma)).toHaveLength(FIXTURE_CENSUS_REQUESTS);
      // The new tenant's full census needs the three-day deadline.
      expect(result.cursor.runKind).toBe("recovery");
      expect(result.vehicles).toHaveLength(12);
      expect(result.census).toEqual(["alpha", "beta", "gamma"]);
      expect(result.warnings.join(" ")).toContain(
        "Kept the accepted census of alpha, beta; reading gamma in full",
      );
    }
  });

  test("a removed tenant's evidence is dropped and the rest stay incremental", async () => {
    const result = await crawl([beta]);
    expect(result.cursor.runKind).toBe("incremental");
    expect(result.requests(alpha)).toEqual([]);
    expect(result.models(beta)).toEqual([]);
    expect(result.vehicles).toHaveLength(4);
    expect(result.census).toEqual(["beta"]);
    expect(result.warnings.join(" ")).toContain("dropped alpha");
  });

  test("a changed qualification rereads only that tenant", async () => {
    const changed = { ...alpha, minimumInventory: 2 };
    const result = await crawl([changed, beta]);
    expect(result.requests(alpha)).toHaveLength(FIXTURE_CENSUS_REQUESTS);
    expect(result.models(beta)).toEqual([]);
    expect(result.cursor.runKind).toBe("recovery");
    expect(result.vehicles).toHaveLength(8);
  });

  test("kept evidence still ages out", async () => {
    // A recovery run carries nothing four or more days old.
    const result = await crawl([alpha, beta, gamma], { now: start + 4 * DAY });
    expect(result.models(alpha)).toHaveLength(4);
    expect(result.models(beta)).toHaveLength(4);
  });

  test("a census past the seven-day limit carries nothing", async () => {
    const result = await crawl([alpha, beta], { now: start + 7 * DAY });
    expect(result.cursor.runKind).toBe("recovery");
    expect(result.reads).toHaveLength(2 * FIXTURE_CENSUS_REQUESTS);
    expect(result.vehicles).toHaveLength(8);
  });

  test("unmatched or corrupt evidence reads every tenant in full", async () => {
    const { census } = savedCensus;
    const corrupt = {
      ...census,
      tenants: census.tenants.map((t) => ({ ...t, acceptedAt: start + 1 })),
    };
    for (const options of [
      { previous: { checksum: "e1-00000000" } },
      { previous: { stateHash: "00000000" } },
      { census: corrupt },
      { census: { ...census, tenants: census.tenants.slice(1) } },
    ]) {
      const result = await crawl([alpha, beta, gamma], options);
      expect(result.cursor.runKind).toBe("cold");
      expect(result.reads).toHaveLength(3 * FIXTURE_CENSUS_REQUESTS);
    }
    const unmatched = await crawl([gamma]);
    expect(unmatched.cursor.runKind).toBe("cold");
    expect(unmatched.requests(gamma)).toHaveLength(FIXTURE_CENSUS_REQUESTS);
  });

  test("an unfinished run's census never seeds another run", () => {
    const { cursor } = inFlight;
    expect(cursor.stateHash).toBeTruthy();
    expect(cursor.statePath).toBeTruthy();
    expect(UrgiisCursor.acceptedCensus(cursor)).toBeNull();
    expect(UrgiisCursor.acceptedCensus(savedCensus.cursor)).toEqual({
      path: savedCensus.cursor.statePath,
      stateHash: savedCensus.cursor.stateHash,
    });
  });

  test("an unfinished run of the previous code continues where it stopped", async () => {
    const tenants = [alpha, beta, gamma, fixtureTenant("delta")];
    const store = IngestionSnapshotStore.memory();
    const statePath = await store.putCheckpointState({
      runId: "old",
      source: "urgiis",
      state: inFlight.census,
    });
    const result = await crawlFixtures({
      tenants,
      store,
      // A later UTC day, within the cold run's three-day deadline.
      now: start + 2 * DAY,
      resume: { ...inFlight.cursor, statePath },
    });
    const total = tenants.length * FIXTURE_CENSUS_REQUESTS;
    expect(result.reads).toHaveLength(total - inFlight.cursor.requests);
    // Nothing already read is read again.
    expect(result.reads.some((url) => url.startsWith(alpha.origin))).toBe(
      false,
    );
    const done = new Set(inFlight.cursor.entries.map((entry) => entry.url));
    expect(
      result.reads.filter((url) => isModelRead(url) && done.has(url)),
    ).toEqual([]);
    expect(result.cursor).toMatchObject({
      phase: "complete",
      runKind: "cold",
      startedAt: inFlight.cursor.startedAt,
      requests: total,
    });
    // Alpha's cars were emitted before the stop.
    expect(result.vehicles).toHaveLength(12);
  });

  test("a run already in progress fails closed", () => {
    const initial = UrgiisRunCursor.initial([alpha, beta]);
    if (initial.phase === "complete") throw new Error("Expected a crawl");
    const running = UrgiisRunCursor.checkpoint(
      { ...initial, startedAt: 1, asOf: 1 },
      [alpha, beta],
    );
    const wire = UrgiisRunCursor.serialize(running, [alpha, beta]);
    expect(() => UrgiisRunCursor.fromWire(wire, [alpha, beta, gamma])).toThrow(
      "qualification changed",
    );
    // Nor does a run's own census drop a tenant once it has started.
    expect(() => UrgiisCensus.parse(savedCensus.census, [beta], start)).toThrow(
      "qualification changed",
    );
  });
});
