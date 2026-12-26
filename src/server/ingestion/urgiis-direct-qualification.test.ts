import { expect, test } from "bun:test";
import { Effect } from "effect";
import { IisSupplierIdentityError } from "./iis-supplier-identity";
import { iisDocument } from "./urgiis-catalog";
import { UrgiisCensus } from "./urgiis-census";
import { resumeUrgiisCensus } from "./urgiis-census-session";
import { URGIIS_TENANTS } from "./urgiis-configuration";
import { UrgiisCursor, tenantScope } from "./urgiis-cursor";
import { UrgiisReplayArchive } from "./urgiis-replay-archive";
import { validateUrgiisSnapshot } from "./urgiis-snapshot";
import { UrgiisTenant } from "./urgiis-tenant";
import { urgiisFingerprint } from "./urgiis-traversal";
import tilghmansGeocode from "./urgiis-test-fixtures/tilghmans-geocode.json";
import fitzGeocode from "./urgiis-test-fixtures/fitz-geocode.json";

const admitted = [
  {
    code: "tilghmans",
    transport: "proxy",
    accepted: 3422,
    accounting: {
      recordsProcessed: 3672,
      recordsExcluded: 0,
      recordsRejected: 250,
      duplicateVehicles: 0,
    },
    placeholderStocks: [] as readonly string[],
    state: "NJ",
  },
  {
    code: "fitz",
    transport: "proxy",
    accepted: 545,
    accounting: {
      recordsProcessed: 789,
      recordsExcluded: 210,
      recordsRejected: 34,
      duplicateVehicles: 0,
    },
    placeholderStocks: ["NOF", "GFS", "BP001"] as readonly string[],
    state: "NY",
  },
] as const;

for (const proof of admitted) {
  test(`${proof.code} passes full-census admission with a one-third floor`, async () => {
    const tenant = URGIIS_TENANTS.find((t) => t.code === proof.code);
    if (!tenant) throw new Error(`Missing URG tenant ${proof.code}`);
    expect(tenant.transport).toBe(proof.transport);
    expect(tenant.skipBlankVin).toBe(false);
    expect(tenant.placeholderStocks).toEqual(proof.placeholderStocks);
    expect(tenant.minimumInventory).toBe(Math.floor(proof.accepted / 3));

    const snapshot = await UrgiisReplayArchive.assess(tenant.code, tenant);
    validateUrgiisSnapshot(snapshot, tenant);
    expect(snapshot.vehicles).toHaveLength(proof.accepted);
    expect(snapshot.accounting).toEqual(proof.accounting);
    for (const vehicle of snapshot.vehicles) {
      expect(vehicle.stateAbbr).toBe(proof.state);
      expect(vehicle.locationCode).toBe(tenant.yard.code);
      expect(vehicle.lat).toBe(tenant.yard.lat);
      expect(vehicle.lng).toBe(tenant.yard.lng);
    }
  }, 120_000);
}

test("Tilghman's yard coordinates retain the Census street-address match", () => {
  const tenant = URGIIS_TENANTS.find((t) => t.code === "tilghmans");
  const match = tilghmansGeocode.result.addressMatches[0];
  if (!tenant || !match)
    throw new Error("Missing Tilghman's yard/geocode evidence");
  expect(match.matchedAddress).toBe(
    "1623 GLASSBORO RD, WILLIAMSTOWN, NJ, 08094",
  );
  expect(tenant.yard.lat).toBe(match.coordinates.y);
  expect(tenant.yard.lng).toBe(match.coordinates.x);
});

test("Fitz yard coordinates retain the ArcGIS street-address match", () => {
  const tenant = URGIIS_TENANTS.find((t) => t.code === "fitz");
  const candidate = fitzGeocode.arcgis.candidates[0];
  if (!tenant || !candidate)
    throw new Error("Missing Fitz yard/geocode evidence");
  expect(candidate.address).toBe("2789 Lyons Rd, Geneva, New York, 14456");
  expect(candidate.score).toBe(100);
  expect(tenant.yard.lat).toBe(candidate.location.y);
  expect(tenant.yard.lng).toBe(candidate.location.x);
});

test("fail-closed URG candidates that violated cap, quarantine, or rejection guards stay out", () => {
  const excludedUrgids = ["CC24", "DD58", "PP06", "AA82"];
  for (const urgid of excludedUrgids) {
    expect(URGIIS_TENANTS.some((t) => t.urgid === urgid)).toBe(false);
  }
});

test("fitz supplier identity verification accepts NY57 and fails closed with response evidence when urgid is missing or mismatched", () => {
  const fitz = URGIIS_TENANTS.find((t) => t.code === "fitz");
  if (!fitz) throw new Error("Missing URG tenant fitz");

  const validLiveShape = `<!DOCTYPE html><html lang="en-US"><head><title>Used OEM Import Parts in Geneva, NY | Fitz Auto Parts</title><script type="text/javascript">var urgid = 'NY57';</script></head><body><p>Fitz Auto Parts 2789 Lyons Road Geneva, NY (315) 719-8712</p><script type="text/javascript">var urgid = 'NY57';</script></body></html>`;
  expect(iisDocument(validLiveShape, fitz)).toContain("Fitz Auto Parts");

  const mismatchedSupplier = `<!DOCTYPE html><html><head><title>Other Yard</title><script>var urgid = 'XX99';</script></head><body><p>Fitz Auto Parts 2789 Lyons Road Geneva, NY</p></body></html>`;
  expect(() => iisDocument(mismatchedSupplier, fitz)).toThrow(
    IisSupplierIdentityError,
  );
  expect(() => iisDocument(mismatchedSupplier, fitz)).toThrow(
    "IIS supplier identity changed: expected NY57; observed XX99",
  );

  const interstitialWithoutUrgid = `<!DOCTYPE html><html><head><title>Bot Verification</title></head><body><p>Please verify you are human before continuing.</p></body></html>`;
  let caughtInterstitial: unknown;
  try {
    iisDocument(interstitialWithoutUrgid, fitz);
  } catch (error) {
    caughtInterstitial = error;
  }
  expect(caughtInterstitial).toBeInstanceOf(IisSupplierIdentityError);
  expect(
    caughtInterstitial instanceof Error ? caughtInterstitial.message : "",
  ).toContain(
    "IIS supplier identity changed: expected NY57; observed no supplier declaration",
  );
  expect(
    caughtInterstitial instanceof Error ? caughtInterstitial.message : "",
  ).toContain(`title="Bot Verification"`);
  expect(
    caughtInterstitial instanceof Error ? caughtInterstitial.message : "",
  ).toContain("Please verify you are human");

  const claimsOnlyWithoutUrgid = `<!DOCTYPE html><html><head><title>Fitz Auto Parts</title></head><body><p>Fitz Auto Parts 2789 Lyons Road Geneva, NY (315) 719-8712</p></body></html>`;
  expect(() => iisDocument(claimsOnlyWithoutUrgid, fitz)).toThrow(
    IisSupplierIdentityError,
  );
});

test("reordering tilghmans and fitz to the front keeps every tenant's UrgiisCensus scope intact for incremental resume", async () => {
  expect(UrgiisTenant.active(URGIIS_TENANTS, []).map((t) => t.code)).toEqual([
    "tilghmans",
    "fitz",
    "eagle",
  ]);

  // Reconstruct the pre-reorder tenant list (eagle..stroud, tilghmans, fitz, united..az).
  const byCode = new Map(URGIIS_TENANTS.map((t) => [t.code, t]));
  const previousOrderCodes = [
    "eagle",
    "linders",
    "chuckran",
    "ace-st-paul",
    "chucks",
    "higgins",
    "lambert",
    "norbs",
    "stroud",
    "tilghmans",
    "fitz",
    "united",
    "ace-iowa",
    "lentini",
    "dings",
    "premier",
    "junior-sinn",
    "az",
  ];
  const previousOrder = previousOrderCodes.map((code) => {
    const tenant = byCode.get(code);
    if (!tenant) throw new Error(`Missing URG tenant ${code}`);
    return tenant;
  });

  // Per-tenant qualification (which UrgiisCensus.scope hashes) is identical for
  // every single tenant regardless of array position or transport.
  for (const tenant of URGIIS_TENANTS) {
    const before = previousOrder.find((t) => t.code === tenant.code);
    expect(before).toBeDefined();
    if (!before) continue;
    expect(UrgiisTenant.qualification(tenant)).toEqual(
      UrgiisTenant.qualification(before),
    );
  }

  // Build a valid accepted UrgiisCensus covering every tenant under the
  // previous tenant order, then verify every single tenant's per-tenant scope
  // stays identical and seeds cleanly under the reordered URGIIS_TENANTS.
  const now = Date.UTC(2026, 11, 27, 0, 5, 0);
  const priorAcceptedAt = now - 5 * 60 * 60 * 1000;
  let priorCensus = UrgiisCensus.empty();
  for (const tenant of previousOrder) {
    const makePath = `/${tenant.pathStyle}/ACURA${tenant.pathStyle === "used-parts" ? "/" : ""}`;
    const modelPath = `/${tenant.pathStyle}/ACURA/ILX/`;
    const entries = [
      {
        url: tenant.origin + tenant.ownerPath,
        bytes: 100,
        kind: "owner" as const,
        identity: urgiisFingerprint(tenant.ownerClaims),
      },
      {
        url: tenant.origin + tenant.makesPath,
        bytes: 100,
        kind: "makes" as const,
        controls: [{ path: makePath, label: "ACURA", count: 1 }],
      },
      ...(tenant.arrivalsPath
        ? [
            {
              url: tenant.origin + tenant.arrivalsPath,
              bytes: 100,
              kind: "arrivals" as const,
              records: [],
            },
          ]
        : []),
      {
        url: tenant.origin + makePath,
        bytes: 100,
        kind: "menu" as const,
        controls: [{ path: modelPath, label: "ILX", count: 1 }],
      },
      {
        url: tenant.origin + modelPath,
        bytes: 100,
        kind: "model" as const,
        records: [],
        freshness: { kind: "read" as const, readAt: priorAcceptedAt },
      },
    ];
    priorCensus = UrgiisCensus.accept(
      priorCensus,
      tenant,
      entries,
      priorAcceptedAt,
    );
  }
  const stateHash = urgiisFingerprint(priorCensus);
  const previousCursor = UrgiisCursor.checkpoint(
    {
      source: "urgiis",
      version: 2,
      scope: tenantScope(previousOrder),
      startedAt: priorAcceptedAt,
      asOf: priorAcceptedAt,
      statePath: "ingestion-runs/dec26/urgiis/state.json.gz",
      stateHash,
      requests: previousOrder.length * 5,
      bytes: previousOrder.length * 500,
      completed: previousOrder.map((t) => ({
        code: t.code,
        accepted: t.minimumInventory,
      })),
      phase: "complete",
    },
    previousOrder,
  );

  expect(previousCursor.scope).not.toBe(tenantScope(URGIIS_TENANTS));
  expect(UrgiisCursor.acceptedCensus(previousCursor)).toEqual({
    path: "ingestion-runs/dec26/urgiis/state.json.gz",
    stateHash,
  });

  const seeded = UrgiisCensus.seed(priorCensus, stateHash, URGIIS_TENANTS, now);
  expect(seeded.dropped).toEqual([]);
  expect(seeded.census.tenants).toHaveLength(URGIIS_TENANTS.length);
  for (const tenant of URGIIS_TENANTS) {
    const beforeScope = priorCensus.tenants.find(
      (t) => t.code === tenant.code,
    )?.scope;
    const afterScope = seeded.census.tenants.find(
      (t) => t.code === tenant.code,
    )?.scope;
    expect(afterScope).toBe(beforeScope);
  }

  const resumed = await Effect.runPromise(
    resumeUrgiisCensus(
      UrgiisCursor.initial(URGIIS_TENANTS),
      URGIIS_TENANTS,
      now,
      {
        previousCursor,
        loadCensus: async () => priorCensus,
        censusSeeds: new Map(),
      },
    ),
  );
  expect(resumed.census.tenants).toHaveLength(URGIIS_TENANTS.length);
  expect(resumed.begun?.runKind).toBe("incremental");
  expect(resumed.begun?.stateHash).toBe(stateHash);
});
