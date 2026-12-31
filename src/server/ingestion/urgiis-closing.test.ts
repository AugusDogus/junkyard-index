import { expect, test } from "bun:test";
import { Effect } from "effect";
import { IngestionSnapshotStore } from "./ingestion-snapshot-store";
import { urgiisBadgeLimit, urgiisClosingEvidence } from "./urgiis-closing";
import { streamUrgiisInventory } from "./urgiis-connector";
import { UrgiisCursor } from "./urgiis-cursor";
import type { UrgiisEntry } from "./urgiis-traversal";
import type { UrgiisRecord } from "./urgiis-schema";
import type { UrgiisTenant } from "./urgiis-tenant";
import type { CanonicalVehicle } from "./types";

const record: UrgiisRecord = {
  years: [],
  titles: [],
  vins: [],
  inquiries: [],
  destinations: [],
  stock: null,
  image: null,
  date: null,
};
const menu = (counts: readonly number[]): UrgiisEntry => ({
  kind: "menu",
  url: "https://example.com/parts/ACURA",
  bytes: 100,
  controls: counts.map((count, i) => ({
    path: `/parts/ACURA/M${i}/`,
    label: `M${i}`,
    count,
  })),
});
const models = (sizes: readonly number[]): UrgiisEntry[] =>
  sizes.map((size, i) => ({
    kind: "model",
    freshness: { kind: "read", readAt: 0 },
    url: `https://example.com/parts/ACURA/M${i}/`,
    bytes: 100,
    records: Array.from({ length: size }, () => record),
  }));

test("URG IIS bounds absolute badge drift by the enumerated cards, not badge totals", () => {
  const entries: UrgiisEntry[] = [
    ...models([300, 300, 300, 100]),
    {
      kind: "makes",
      url: "https://example.com/parts/makes/",
      bytes: 100,
      controls: [{ path: "/parts/ACURA", label: "ACURA", count: 1000000 }],
    },
  ];
  expect(urgiisBadgeLimit(entries)).toBe(10);
  expect(urgiisBadgeLimit(models([399]))).toBe(3);
  expect(urgiisBadgeLimit(models([400]))).toBe(4);
  expect(
    urgiisClosingEvidence(menu([100, 100]), menu([105, 95]), entries, {
      makes: 0,
      models: 0,
    }),
  ).toEqual({ kind: "valid", badgeDrift: { makes: 0, models: 10 } });
  expect(
    urgiisClosingEvidence(menu([100, 100]), menu([106, 95]), entries, {
      makes: 0,
      models: 0,
    }),
  ).toMatchObject({ kind: "drift", repairable: true });
});

test("URG IIS rejects growth reaching the advertised or observed native cap", () => {
  for (const [before, after, observed] of [
    [499, 500, 1],
    [500, 501, 1],
    [499, 500, 0],
    [1, 2, 499],
  ] as const) {
    expect(
      urgiisClosingEvidence(menu([before]), menu([after]), models([observed]), {
        makes: 0,
        models: 0,
      }),
    ).toMatchObject({
      kind: "drift",
      repairable: false,
      message: expect.stringContaining("500-card"),
    });
  }
  expect(
    urgiisClosingEvidence(menu([498]), menu([499]), models([498]), {
      makes: 0,
      models: 0,
    }).kind,
  ).toBe("valid");
  expect(
    urgiisClosingEvidence(menu([500]), menu([500]), models([1]), {
      makes: 0,
      models: 0,
    }).kind,
  ).toBe("valid");
});

test("URG IIS rejects disappearing models even when their badge is zero", () => {
  expect(
    urgiisClosingEvidence(menu([1, 0]), menu([1]), models([1, 0]), {
      makes: 0,
      models: 0,
    }),
  ).toMatchObject({ kind: "drift", repairable: true });
});

test("URG IIS retries an empty model whose closing badge reaches the small-model threshold", () => {
  expect(
    urgiisClosingEvidence(menu([1]), menu([2]), models([0]), {
      makes: 0,
      models: 0,
    }),
  ).toMatchObject({
    kind: "retry",
    models: expect.arrayContaining([expect.objectContaining({ count: 2 })]),
  });
  expect(
    urgiisClosingEvidence(menu([0]), menu([1]), models([0]), {
      makes: 0,
      models: 0,
    }).kind,
  ).toBe("valid");
});

test("URG IIS marks owner identity changes as non-repairable drift", () => {
  const openOwner: UrgiisEntry = {
    kind: "owner",
    url: "https://example.com/",
    bytes: 100,
    identity: "aaaa1111",
  };
  const closeOwner: UrgiisEntry = {
    kind: "owner",
    url: "https://example.com/",
    bytes: 100,
    identity: "bbbb2222",
  };
  expect(
    urgiisClosingEvidence(openOwner, closeOwner, [openOwner], {
      makes: 0,
      models: 0,
    }),
  ).toMatchObject({ kind: "drift", repairable: false });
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
const validVin = (serial: number) => {
  const draft = `19UDE2F70GA${String(serial).padStart(6, "0")}`;
  const sum = [...draft].reduce(
    (total, c, i) =>
      total + (VIN_VALUES[c] ?? Number(c)) * (VIN_WEIGHTS[i] ?? 0),
    0,
  );
  const digit = sum % 11 === 10 ? "X" : String(sum % 11);
  return draft.slice(0, 8) + digit + draft.slice(9);
};

interface SyntheticModel {
  readonly makeSlug: string;
  readonly makeLabel: string;
  readonly modelSlug: string;
  readonly modelLabel: string;
  readonly count: number;
  readonly serialStart: number;
  readonly cards: number;
}

const makeSyntheticTenant = (
  code: string,
  overrides: Partial<UrgiisTenant> = {},
): UrgiisTenant => ({
  code,
  origin: `https://${code}.example.com`,
  urgid: "NJ11",
  pathStyle: "used-parts",
  makesPath: "/used-parts/makes/",
  arrivalsPath: null,
  ownerPath: "/",
  ownerClaims: ["Tilghmans Auto Parts II", "1623 Glassboro Rd."],
  cookie: null,
  pacingMs: 0,
  requestTimeoutMs: 40_000,
  minimumInventory: 1,
  photoCodes: ["nj11"],
  skipBlankVin: false,
  placeholderStocks: [],
  attribution: { kind: "site" },
  yard: {
    source: "urgiis",
    code,
    name: `${code} Yard`,
    operator: `${code} Yard`,
    address: "1623 Glassboro Rd.",
    city: "Williamstown",
    state: "NJ",
    postalCode: "08094",
    lat: 39.69,
    lng: -75.06,
    phone: null,
    email: null,
    websiteUrl: `https://${code}.example.com/`,
  },
  ...overrides,
});

function buildSyntheticPages(
  tenant: UrgiisTenant,
  specs: readonly SyntheticModel[],
  options: { urgid?: string; ownerText?: string } = {},
) {
  const urgid = options.urgid ?? tenant.urgid;
  const ownerText = options.ownerText ?? tenant.ownerClaims.join(" ");
  const wrap = (body: string) =>
    `<html><head><title>Parts</title></head><body><script>var urgid = '${urgid}';</script>${ownerText}<div id="iiscont">${body}</div></body></html>`;
  const anchor = (path: string, label: string, count: number) =>
    `<a href="${path}">${label}<span class="badge">${count}</span></a>`;
  const style = tenant.pathStyle;
  const makeSuffix = style === "used-parts" ? "/" : "";
  const modelSuffix = style === "used-parts" ? "" : "/";
  const makesMap = new Map<
    string,
    { path: string; label: string; count: number; models: SyntheticModel[] }
  >();
  for (const spec of specs) {
    const makePath = `/${style}/${spec.makeSlug}${makeSuffix}`;
    const group = makesMap.get(makePath) ?? {
      path: makePath,
      label: spec.makeLabel,
      count: 0,
      models: [],
    };
    group.count += spec.count;
    group.models.push(spec);
    makesMap.set(makePath, group);
  }
  const pages = new Map<string, string>();
  pages.set(tenant.ownerPath, wrap(""));
  pages.set(
    tenant.makesPath,
    wrap(
      `<div class="iisMakesMenu">${[...makesMap.values()]
        .map((m) => anchor(m.path, m.label, m.count))
        .join("")}</div>`,
    ),
  );
  for (const [makePath, group] of makesMap) {
    pages.set(
      makePath,
      wrap(
        `<div id="menumodellist">${group.models
          .map((m) =>
            anchor(
              `/${style}/${m.makeSlug}/${m.modelSlug}${modelSuffix}`,
              m.modelLabel,
              m.count,
            ),
          )
          .join("")}</div>`,
      ),
    );
    for (const m of group.models) {
      const modelPath = `/${style}/${m.makeSlug}/${m.modelSlug}${modelSuffix}`;
      if (m.cards === 0) {
        pages.set(
          modelPath,
          wrap("No Results Found. Try Browsing Our Parts Or Search Again"),
        );
      } else {
        const cardsHtml = Array.from({ length: m.cards }, (_, idx) => {
          const serial = m.serialStart + idx;
          const vin = validVin(serial);
          const stock = `ST${serial}`;
          return `<div class="card-price"><div class="card-img"><img src="https://da8h1v3w8q6n5.cloudfront.net/nj11/images/${stock}/a.jpg"></div><div class="car-details"><b>Stock:</b>${stock}<br><b>Year:</b>2020<br><b>Make/Model:</b>${m.makeLabel} ${m.modelLabel}<br><b>VIN:</b>${vin}<br></div><a href="/${style}/${m.makeSlug}/${m.modelSlug}/${stock}/2020">See Parts</a></div>`;
        }).join("");
        pages.set(modelPath, wrap(`<div class="card-deck">${cardsHtml}</div>`));
      }
    }
  }
  return pages;
}

async function runCrawl(
  tenants: readonly UrgiisTenant[],
  readPage: (url: string, tenant: UrgiisTenant) => string,
) {
  const store = IngestionSnapshotStore.memory();
  let cursor = UrgiisCursor.initial(tenants);
  const reads: string[] = [];
  const vehicles: CanonicalVehicle[] = [];
  const warnings: string[] = [];
  for (let chunk = 0; cursor.phase !== "complete" && chunk < 200; chunk++) {
    const result = await Effect.runPromise(
      streamUrgiisInventory({
        tenants,
        startCursor: cursor,
        now: Date.UTC(2026, 11, 31, 6, 21, 0),
        maxPages: 2,
        loadCensus: async (path) => (await store.load(path)).checkpointState,
        readPage: (url, current) => {
          reads.push(url);
          return Effect.succeed(readPage(url, current));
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
      const statePath = await store.put({
        runId: "test",
        source: "urgiis",
        chunk: {
          vehicles: [],
          observedVins: [],
          checkpointState: result.checkpointState,
        },
      });
      next = UrgiisCursor.checkpoint({ ...next, statePath }, tenants);
    }
    cursor = UrgiisCursor.fromWire(
      UrgiisCursor.serialize(next, tenants),
      tenants,
    );
  }
  return { cursor, reads, vehicles, warnings };
}

test("regression: exact 2026-12-31 Tilghman's closing drift (DODGE/DURANGO 17->16 and KIA/K5 added) self-repairs and publishes with zero duplicates", async () => {
  const tilghmans = makeSyntheticTenant("tilghmans");
  const acuraIlx: SyntheticModel = {
    makeSlug: "ACURA",
    makeLabel: "ACURA",
    modelSlug: "ILX",
    modelLabel: "ILX",
    count: 5,
    serialStart: 1,
    cards: 5,
  };
  const dodgeRam: SyntheticModel = {
    makeSlug: "DODGE",
    makeLabel: "DODGE",
    modelSlug: "RAM",
    modelLabel: "RAM",
    count: 10,
    serialStart: 200,
    cards: 10,
  };
  const kiaOptima: SyntheticModel = {
    makeSlug: "KIA",
    makeLabel: "KIA",
    modelSlug: "OPTIMA",
    modelLabel: "OPTIMA",
    count: 5,
    serialStart: 300,
    cards: 5,
  };
  const toyotaCamry: SyntheticModel = {
    makeSlug: "TOYOTA",
    makeLabel: "TOYOTA",
    modelSlug: "CAMRY",
    modelLabel: "CAMRY",
    count: 8,
    serialStart: 400,
    cards: 8,
  };
  const openingSpecs: SyntheticModel[] = [
    acuraIlx,
    {
      makeSlug: "DODGE",
      makeLabel: "DODGE",
      modelSlug: "DURANGO",
      modelLabel: "DURANGO",
      count: 17,
      serialStart: 100,
      cards: 17,
    },
    dodgeRam,
    kiaOptima,
    toyotaCamry,
  ];
  const updatedSpecs: SyntheticModel[] = [
    acuraIlx,
    {
      makeSlug: "DODGE",
      makeLabel: "DODGE",
      modelSlug: "DURANGO",
      modelLabel: "DURANGO",
      count: 16,
      serialStart: 100,
      cards: 16,
    },
    dodgeRam,
    kiaOptima,
    {
      makeSlug: "KIA",
      makeLabel: "KIA",
      modelSlug: "K5",
      modelLabel: "K5",
      count: 1,
      serialStart: 500,
      cards: 1,
    },
    toyotaCamry,
  ];
  const beforeSync = buildSyntheticPages(tilghmans, openingSpecs);
  const afterSync = buildSyntheticPages(tilghmans, updatedSpecs);

  // Mirror 2026-12-31 exact timeline: closing owner & makes & ACURA still see
  // pre-sync state; sync lands right before closing DODGE (06:54:19Z) and KIA (06:56:15Z).
  let dodgeMenuReads = 0;
  let syncLanded = false;
  const { cursor, reads, vehicles } = await runCrawl([tilghmans], (url) => {
    const pathname = new URL(url).pathname;
    if (pathname === "/used-parts/DODGE/") {
      dodgeMenuReads++;
      if (dodgeMenuReads === 2) syncLanded = true;
    }
    return (syncLanded ? afterSync : beforeSync).get(pathname) ?? "";
  });

  expect(cursor.completed).toEqual([{ code: "tilghmans", accepted: 45 }]);
  expect(vehicles).toHaveLength(45);
  expect(new Set(vehicles.map((v) => v.vin)).size).toBe(45);
  expect(vehicles.some((v) => v.vin === validVin(500))).toBe(true);
  expect(vehicles.some((v) => v.vin === validVin(116))).toBe(false);

  // Unchanged models were read ONLY once (never re-read during self-repair).
  const countReads = (path: string) =>
    reads.filter((u) => new URL(u).pathname === path).length;
  expect(countReads("/used-parts/ACURA/ILX")).toBe(1);
  expect(countReads("/used-parts/DODGE/RAM")).toBe(1);
  expect(countReads("/used-parts/KIA/OPTIMA")).toBe(1);
  expect(countReads("/used-parts/TOYOTA/CAMRY")).toBe(1);
  // Only the two changed/added models were reread in the repair round.
  expect(countReads("/used-parts/DODGE/DURANGO")).toBe(2);
  expect(countReads("/used-parts/KIA/K5")).toBe(1);
});

test("closing self-repair handles added make, removed make, removed model, and >1% badge drift without duplicating vehicles", async () => {
  const yard = makeSyntheticTenant("drift-yard");
  const acuraIlx: SyntheticModel = {
    makeSlug: "ACURA",
    makeLabel: "ACURA",
    modelSlug: "ILX",
    modelLabel: "ILX",
    count: 5,
    serialStart: 1,
    cards: 5,
  };
  const openingSpecs: SyntheticModel[] = [
    acuraIlx,
    {
      makeSlug: "FORD",
      makeLabel: "FORD",
      modelSlug: "FOCUS",
      modelLabel: "FOCUS",
      count: 4,
      serialStart: 100,
      cards: 4,
    },
    {
      makeSlug: "FORD",
      makeLabel: "FORD",
      modelSlug: "FIESTA",
      modelLabel: "FIESTA",
      count: 2,
      serialStart: 150,
      cards: 2,
    },
    {
      makeSlug: "SAAB",
      makeLabel: "SAAB",
      modelSlug: "93",
      modelLabel: "93",
      count: 2,
      serialStart: 200,
      cards: 2,
    },
  ];
  const updatedSpecs: SyntheticModel[] = [
    acuraIlx,
    // FOCUS badge grows by +5 (> 1% limit of 3); FIESTA removed; SAAB make removed; RIVIAN make added.
    {
      makeSlug: "FORD",
      makeLabel: "FORD",
      modelSlug: "FOCUS",
      modelLabel: "FOCUS",
      count: 9,
      serialStart: 100,
      cards: 9,
    },
    {
      makeSlug: "RIVIAN",
      makeLabel: "RIVIAN",
      modelSlug: "R1T",
      modelLabel: "R1T",
      count: 2,
      serialStart: 300,
      cards: 2,
    },
  ];
  const before = buildSyntheticPages(yard, openingSpecs);
  const after = buildSyntheticPages(yard, updatedSpecs);

  let makesReads = 0;
  const { cursor, reads, vehicles } = await runCrawl([yard], (url) => {
    const pathname = new URL(url).pathname;
    if (pathname === yard.makesPath) makesReads++;
    return (makesReads >= 2 ? after : before).get(pathname) ?? "";
  });

  expect(cursor.completed).toEqual([{ code: "drift-yard", accepted: 16 }]);
  expect(vehicles).toHaveLength(16);
  expect(new Set(vehicles.map((v) => v.vin)).size).toBe(16);
  expect(vehicles.some((v) => v.vin === validVin(300))).toBe(true);
  expect(vehicles.some((v) => v.vin === validVin(150))).toBe(false);
  expect(vehicles.some((v) => v.vin === validVin(200))).toBe(false);
  // Unchanged ACURA/ILX was read only once; removed SAAB menu was NOT fetched during closing.
  expect(
    reads.filter((u) => new URL(u).pathname === "/used-parts/ACURA/ILX"),
  ).toHaveLength(1);
  expect(
    reads.filter((u) => new URL(u).pathname === "/used-parts/SAAB/"),
  ).toHaveLength(1);
});

test("when a yard keeps mutating past the 1-round repair cap, it blocks cleanly while sibling yards still publish", async () => {
  const mutating = makeSyntheticTenant("mutating");
  const healthy = makeSyntheticTenant("healthy");
  const v1: SyntheticModel[] = [
    {
      makeSlug: "KIA",
      makeLabel: "KIA",
      modelSlug: "OPTIMA",
      modelLabel: "OPTIMA",
      count: 5,
      serialStart: 1,
      cards: 5,
    },
  ];
  const v2: SyntheticModel[] = [
    ...v1,
    {
      makeSlug: "KIA",
      makeLabel: "KIA",
      modelSlug: "K5",
      modelLabel: "K5",
      count: 1,
      serialStart: 100,
      cards: 1,
    },
  ];
  const v3: SyntheticModel[] = [
    ...v2,
    {
      makeSlug: "KIA",
      makeLabel: "KIA",
      modelSlug: "SOUL",
      modelLabel: "SOUL",
      count: 1,
      serialStart: 200,
      cards: 1,
    },
  ];
  const pages1 = buildSyntheticPages(mutating, v1);
  const pages2 = buildSyntheticPages(mutating, v2);
  const pages3 = buildSyntheticPages(mutating, v3);
  const healthyPages = buildSyntheticPages(healthy, [
    {
      makeSlug: "HONDA",
      makeLabel: "HONDA",
      modelSlug: "CIVIC",
      modelLabel: "CIVIC",
      count: 3,
      serialStart: 500,
      cards: 3,
    },
  ]);

  let kiaMenuReads = 0;
  const { cursor, vehicles } = await runCrawl(
    [mutating, healthy],
    (url, current) => {
      const pathname = new URL(url).pathname;
      if (current.code === "healthy") return healthyPages.get(pathname) ?? "";
      if (pathname === "/used-parts/KIA/") kiaMenuReads++;
      // Opening (read 1) = v1; closing round 0 & repair (reads 2-3) = v2; repeated closing (read 4) = v3.
      const active =
        kiaMenuReads <= 1 ? pages1 : kiaMenuReads <= 3 ? pages2 : pages3;
      return active.get(pathname) ?? "";
    },
  );

  expect(cursor.completed).toEqual([
    {
      code: "mutating",
      blocked: expect.stringContaining("still changing after self-repair"),
    },
    { code: "healthy", accepted: 3 },
  ]);
  expect(vehicles).toHaveLength(3);
  expect(vehicles.every((v) => v.locationCode === "healthy")).toBe(true);
});

test("supplier change during closing repair blocks immediately and floor guard still holds after self-repair", async () => {
  // 1. Supplier change during closing repair blocks immediately.
  const supplierYard = makeSyntheticTenant("supplier-yard");
  const openSpecs: SyntheticModel[] = [
    {
      makeSlug: "KIA",
      makeLabel: "KIA",
      modelSlug: "OPTIMA",
      modelLabel: "OPTIMA",
      count: 5,
      serialStart: 1,
      cards: 5,
    },
  ];
  const driftedSpecs: SyntheticModel[] = [
    ...openSpecs,
    {
      makeSlug: "KIA",
      makeLabel: "KIA",
      modelSlug: "K5",
      modelLabel: "K5",
      count: 1,
      serialStart: 50,
      cards: 1,
    },
  ];
  const before = buildSyntheticPages(supplierYard, openSpecs);
  const drifted = buildSyntheticPages(supplierYard, driftedSpecs);
  const foreignSupplier = buildSyntheticPages(supplierYard, driftedSpecs, {
    urgid: "ZZ99",
  });
  let makesReads = 0;
  let kiaReads = 0;
  const supplierRun = await runCrawl([supplierYard], (url) => {
    const pathname = new URL(url).pathname;
    if (pathname === supplierYard.makesPath) {
      makesReads++;
      // 3rd makes read is the repair refresh; return foreign supplier!
      if (makesReads >= 3) return foreignSupplier.get(pathname) ?? "";
    }
    if (pathname === "/used-parts/KIA/") kiaReads++;
    return (kiaReads >= 2 ? drifted : before).get(pathname) ?? "";
  });
  expect(supplierRun.cursor.completed).toEqual([
    { code: "supplier-yard", blocked: expect.stringContaining("supplier") },
  ]);
  expect(supplierRun.vehicles).toHaveLength(0);

  // 2. Floor guard still holds if repaired catalog drops below minimumInventory.
  const floorYard = makeSyntheticTenant("floor-yard", { minimumInventory: 10 });
  const floorBefore = buildSyntheticPages(floorYard, [
    {
      makeSlug: "FORD",
      makeLabel: "FORD",
      modelSlug: "F150",
      modelLabel: "F150",
      count: 12,
      serialStart: 1,
      cards: 12,
    },
  ]);
  const floorAfter = buildSyntheticPages(floorYard, [
    {
      makeSlug: "FORD",
      makeLabel: "FORD",
      modelSlug: "F150",
      modelLabel: "F150",
      count: 4,
      serialStart: 1,
      cards: 4,
    },
  ]);
  let fordReads = 0;
  const floorRun = await runCrawl([floorYard], (url) => {
    const pathname = new URL(url).pathname;
    if (pathname === "/used-parts/FORD/") fordReads++;
    return (fordReads >= 2 ? floorAfter : floorBefore).get(pathname) ?? "";
  });
  expect(floorRun.cursor.completed).toEqual([
    { code: "floor-yard", blocked: expect.stringContaining("minimum") },
  ]);
  expect(floorRun.vehicles).toHaveLength(0);
});
