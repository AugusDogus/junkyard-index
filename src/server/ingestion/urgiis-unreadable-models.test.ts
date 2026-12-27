import { expect, test } from "bun:test";
import { Effect } from "effect";
import { extractChunkPreservedModels } from "../../../scripts/ingestion-container/server";
import { IngestionSnapshotStore } from "./ingestion-snapshot-store";
import { URGIIS_DAY_MS as DAY } from "./urgiis-census";
import { streamUrgiisInventory } from "./urgiis-connector";
import { UrgiisCursor } from "./urgiis-cursor";
import { validateUrgiisSnapshot } from "./urgiis-snapshot";
import type { UrgiisTenant } from "./urgiis-tenant";
import type { CanonicalVehicle } from "./types";

const makeTenant = (
  code: string,
  overrides: Partial<UrgiisTenant> = {},
): UrgiisTenant => ({
  code,
  origin: `https://${code}.example.com`,
  urgid: "AA01",
  pathStyle: "parts",
  makesPath: "/parts/makes/",
  arrivalsPath: "/recent-arrivals/",
  ownerPath: "/",
  ownerClaims: ["Test Yard", "123 Main St"],
  cookie: null,
  pacingMs: 0,
  requestTimeoutMs: 40_000,
  minimumInventory: 1,
  photoCodes: ["aa01"],
  skipBlankVin: false,
  placeholderStocks: [],
  attribution: { kind: "site" },
  yard: {
    source: "urgiis",
    code,
    name: `${code} Yard`,
    operator: `${code} Yard`,
    address: "123 Main St",
    city: "Test City",
    state: "MA",
    postalCode: "01001",
    lat: 42,
    lng: -71,
    phone: null,
    email: null,
    websiteUrl: `https://${code}.example.com/`,
  },
  ...overrides,
});

const VIN_WEIGHTS = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2];
const VIN_VALUES: Record<string, number> = {
  A: 1,
  D: 4,
  E: 5,
  F: 6,
  G: 7,
  U: 4,
};
const vinFor = (serial: number) => {
  const draft = `19UDE2F70GA${String(serial).padStart(6, "0")}`;
  const sum = [...draft].reduce(
    (total, c, i) =>
      total + (VIN_VALUES[c] ?? Number(c)) * (VIN_WEIGHTS[i] ?? 0),
    0,
  );
  const digit = sum % 11 === 10 ? "X" : String(sum % 11);
  return draft.slice(0, 8) + digit + draft.slice(9);
};

const doc = (body: string) =>
  `<html><head><title>Recent Arrivals</title></head><body><script>var urgid = 'AA01';</script>Test Yard 123 Main St<div id="iiscont">${body}</div></body></html>`;
const emptyPage = doc(
  "No Results Found. Try Browsing Our Parts Or Search Again",
);
const link = (path: string, label: string, count: number) =>
  `<a href="${path}">${label}<span class="badge">${count}</span></a>`;

interface ModelSpec {
  readonly makeSlug: string;
  readonly makeLabel: string;
  readonly modelSlug: string;
  readonly modelLabel: string;
  readonly count: number;
  readonly cards: number;
}

function buildSite(
  tenant: UrgiisTenant,
  specs: readonly ModelSpec[],
  emptySlugs: ReadonlySet<string>,
) {
  const style = tenant.pathStyle;
  const makeSuffix = style === "used-parts" ? "/" : "";
  const makesMap = new Map<
    string,
    { path: string; label: string; count: number; models: ModelSpec[] }
  >();
  for (const spec of specs) {
    const makePath = `/${style}/${spec.makeSlug}${makeSuffix}`;
    const existing = makesMap.get(makePath) ?? {
      path: makePath,
      label: spec.makeLabel,
      count: 0,
      models: [],
    };
    existing.count += spec.count;
    existing.models.push(spec);
    makesMap.set(makePath, existing);
  }
  const pages = new Map<string, string>();
  pages.set(tenant.ownerPath, doc(""));
  pages.set(
    tenant.makesPath,
    doc(
      `<div class="iisMakesMenu">${[...makesMap.values()]
        .map((m) => link(m.path, m.label, m.count))
        .join("")}</div>`,
    ),
  );
  if (tenant.arrivalsPath) pages.set(tenant.arrivalsPath, emptyPage);

  let serial = 1;
  for (const [makePath, group] of makesMap) {
    pages.set(
      makePath,
      doc(
        `<div id="menumodellist">${group.models
          .map((m) =>
            link(`/${style}/${m.makeSlug}/${m.modelSlug}/`, m.modelLabel, m.count),
          )
          .join("")}</div>`,
      ),
    );
    for (const m of group.models) {
      const modelPath = `/${style}/${m.makeSlug}/${m.modelSlug}/`;
      const slugKey = `${m.makeSlug}/${m.modelSlug}`;
      const baseSerial = serial;
      serial += m.cards;
      if (emptySlugs.has(slugKey) || m.cards === 0) {
        pages.set(modelPath, emptyPage);
      } else {
        const cardsHtml = Array.from({ length: m.cards }, (_, idx) => {
          const s = baseSerial + idx;
          const vin = vinFor(s);
          const stock = `ST${s}`;
          const donorModel =
            tenant.modelEncoding === "literal-ampersand"
              ? m.modelSlug.replaceAll("_-and_", "_and__")
              : m.modelSlug;
          return `<div class="card-price"><div class="card-img"><img src="https://da8h1v3w8q6n5.cloudfront.net/aa01/images/${stock}/a.jpg"></div><div class="car-details"><b>Stock:</b>${stock}<br><b>Year:</b>2018<br><b>Make/Model:</b>${m.makeLabel} ${m.modelLabel}<br><b>VIN:</b>${vin}<br></div><a href="/${style}/${m.makeSlug}/${donorModel}/${stock}/2018">See Parts</a></div>`;
        }).join("");
        pages.set(modelPath, doc(`<div class="card-deck">${cardsHtml}</div>`));
      }
    }
  }
  return pages;
}

async function runTenant(
  tenant: UrgiisTenant,
  pages: ReadonlyMap<string, string>,
  options: {
    now: number;
    store: ReturnType<typeof IngestionSnapshotStore.memory>;
    previousCursor?: unknown;
  },
) {
  let cursor = UrgiisCursor.initial([tenant]);
  const reads: string[] = [];
  const vehicles: CanonicalVehicle[] = [];
  const warnings: string[] = [];
  for (let chunk = 0; cursor.phase !== "complete" && chunk < 100; chunk++) {
    const result = await Effect.runPromise(
      streamUrgiisInventory({
        tenants: [tenant],
        startCursor: cursor,
        previousCursor: options.previousCursor,
        now: options.now,
        loadCensus: async (path) =>
          (await options.store.load(path)).checkpointState,
        maxPages: 3,
        readPage: (url) => {
          reads.push(url);
          const pathname = new URL(url).pathname;
          return Effect.succeed(pages.get(pathname) ?? "");
        },
        onBatch: (batch) =>
          Effect.sync(() => {
            vehicles.push(...batch);
          }),
      }),
    );
    warnings.push(...result.warnings);
    let next = result.cursor;
    if (result.checkpointState) {
      const statePath = await options.store.put({
        runId: "test",
        source: "urgiis",
        chunk: {
          vehicles: [],
          observedVins: [],
          checkpointState: result.checkpointState,
        },
      });
      next = UrgiisCursor.checkpoint({ ...next, statePath }, [tenant]);
    }
    cursor = UrgiisCursor.fromWire(
      UrgiisCursor.serialize(next, [tenant]),
      [tenant],
    );
  }
  return { cursor, reads, vehicles, warnings };
}

test("an empty badged model within the 30% cap becomes unreadable and publishes the rest of the yard (parts and used-parts)", async () => {
  const start = Date.UTC(2026, 11, 20, 7, 0, 0);
  for (const pathStyle of ["parts", "used-parts"] as const) {
    const tenant = makeTenant(`yard-${pathStyle}`, {
      pathStyle,
      makesPath: `/${pathStyle}/makes/`,
    });
    const specs: ModelSpec[] = [
      { makeSlug: "CHEVROLET", makeLabel: "CHEVROLET", modelSlug: "EQUINOX", modelLabel: "EQUINOX", count: 25, cards: 2 },
      { makeSlug: "CHEVROLET", makeLabel: "CHEVROLET", modelSlug: "CRUZE", modelLabel: "CRUZE", count: 35, cards: 3 },
      { makeSlug: "FORD", makeLabel: "FORD", modelSlug: "FUSION", modelLabel: "FUSION", count: 40, cards: 4 },
      // Badge 0 model: genuinely empty, must NOT be marked unreadable.
      { makeSlug: "FORD", makeLabel: "FORD", modelSlug: "FIESTA", modelLabel: "FIESTA", count: 0, cards: 0 },
    ];
    const store = IngestionSnapshotStore.memory();
    const pages = buildSite(tenant, specs, new Set(["CHEVROLET/EQUINOX"]));
    const run1 = await runTenant(tenant, pages, { now: start, store });

    expect(run1.cursor.completed[0]).toEqual({
      code: tenant.code,
      accepted: 7,
      unreadableModels: ["CHEVROLET/EQUINOX"],
      readModels: [
        { make: "CHEVROLET", model: "CRUZE" },
        { make: "FORD", model: "FUSION" },
        { make: "FORD", model: "FIESTA" },
      ],
    });
    expect(run1.vehicles).toHaveLength(7);
    // EQUINOX was read twice (initial + later retry) before becoming unreadable.
    expect(
      run1.reads.filter(
        (u) => u === `${tenant.origin}/${pathStyle}/CHEVROLET/EQUINOX/`,
      ),
    ).toHaveLength(2);

    // Run 2 (next day, unchanged badges): unreadable model is NEVER carried silently;
    // it is re-read, and once it recovers with cards, unreadableModels disappears!
    const recoveredPages = buildSite(tenant, specs, new Set());
    const run2 = await runTenant(tenant, recoveredPages, {
      now: start + DAY,
      store,
      previousCursor: run1.cursor,
    });
    expect(
      run2.reads.filter(
        (u) => u === `${tenant.origin}/${pathStyle}/CHEVROLET/EQUINOX/`,
      ),
    ).toHaveLength(1);
    expect(run2.cursor.completed[0]).toEqual({
      code: tenant.code,
      accepted: 9,
    });
    expect(run2.vehicles).toHaveLength(9);
  }
});

test("unreadable models exceeding 30% of the yard's advertised badges block the tenant", async () => {
  const start = Date.UTC(2026, 11, 20, 7, 0, 0);
  const tenant = makeTenant("over-cap");
  const specs: ModelSpec[] = [
    { makeSlug: "CHEVROLET", makeLabel: "CHEVROLET", modelSlug: "EQUINOX", modelLabel: "EQUINOX", count: 31, cards: 2 },
    { makeSlug: "CHEVROLET", makeLabel: "CHEVROLET", modelSlug: "CRUZE", modelLabel: "CRUZE", count: 35, cards: 3 },
    { makeSlug: "FORD", makeLabel: "FORD", modelSlug: "FUSION", modelLabel: "FUSION", count: 34, cards: 4 },
  ];
  const store = IngestionSnapshotStore.memory();
  const pages = buildSite(tenant, specs, new Set(["CHEVROLET/EQUINOX"]));
  const result = await runTenant(tenant, pages, { now: start, store });

  expect(result.vehicles).toEqual([]);
  expect(result.cursor.completed).toEqual([
    {
      code: tenant.code,
      blocked: expect.stringContaining("30%"),
    },
  ]);
});

test("extractChunkPreservedModels maps unreadable models per yard before cursor packing", () => {
  const extracted = extractChunkPreservedModels("urgiis", {
    completed: [
      {
        code: "norbs",
        accepted: 7000,
        unreadableModels: ["CHEVROLET/EQUINOX", "FORD/FORD_F150_PICKUP"],
        readModels: [{ make: "CHEVROLET", model: "CRUZE" }],
      },
      {
        code: "eagle",
        accepted: 1400,
      },
    ],
  });
  expect(extracted).toEqual([
    {
      code: "norbs",
      unreadableModels: ["CHEVROLET/EQUINOX", "FORD/FORD_F150_PICKUP"],
      readModels: [{ make: "CHEVROLET", model: "CRUZE" }],
    },
  ]);
});

test("validateUrgiisSnapshot accounts for unreadable models in rejection and duplicate denominators", () => {
  const tenant = makeTenant("denom");
  const sampleVehicle: CanonicalVehicle = {
    source: "urgiis",
    vin: "1DENM000000000001",
    year: 2018,
    make: "Chevrolet",
    model: "Cruze",
    stockNumber: "S1",
    imageUrl: null,
    availableDate: "2026-12-20",
    color: null,
    locationCode: tenant.yard.code,
    locationName: tenant.yard.name,
    locationCity: tenant.yard.city,
    state: "Massachusetts",
    stateAbbr: "MA",
    lat: tenant.yard.lat,
    lng: tenant.yard.lng,
    detailsUrl: `${tenant.origin}/parts/CHEVROLET/CRUZE/S1/2018`,
    partsUrl: null,
    pricesUrl: null,
    section: null,
    row: null,
    space: null,
    engine: null,
    trim: null,
    transmission: null,
  };
  const baseSnapshot = {
    vehicles: Array.from({ length: 6_618 }, () => sampleVehicle),
    observedVins: [],
    modeledVehicles: 6_604,
    accounting: {
      recordsProcessed: 7_846,
      recordsExcluded: 387,
      recordsRejected: 807,
      duplicateVehicles: 34,
    },
  };

  // Without unreadable models, 807 / 7459 = 10.82% exceeds the 10% rejection guard.
  expect(() => validateUrgiisSnapshot(baseSnapshot, tenant, 0)).toThrow(
    "failed admission",
  );
  // With 2601 unreadable model badges preserved, 807 / (7459 + 2601) = 8.02% passes.
  expect(() => validateUrgiisSnapshot(baseSnapshot, tenant, 2_601)).not.toThrow();
  // Real rejection spikes above 10% of (eligible + unreadable) still fail closed.
  const spikeSnapshot = {
    ...baseSnapshot,
    vehicles: Array.from({ length: 6_415 }, () => sampleVehicle),
    accounting: {
      ...baseSnapshot.accounting,
      recordsRejected: 1_010,
    },
  };
  expect(() => validateUrgiisSnapshot(spikeSnapshot, tenant, 2_601)).toThrow(
    "failed admission",
  );
});
