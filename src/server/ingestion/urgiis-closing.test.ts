import { expect, test } from "bun:test";
import { Effect } from "effect";
import { IngestionSnapshotStore } from "./ingestion-snapshot-store";
import { urgiisBadgeLimit, urgiisClosingEvidence } from "./urgiis-closing";
import { urgiisError, type UrgiisError } from "./urgiis-client";
import { streamUrgiisInventory } from "./urgiis-connector";
import { UrgiisCursor } from "./urgiis-cursor";
import { streamUrgiisRun } from "./urgiis-run";
import { UrgiisRunCursor } from "./urgiis-run-cursor";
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

test("URG IIS marks owner identity changes as non-repairable drift and separates directory drift wording", () => {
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
  ).toMatchObject({
    kind: "drift",
    repairable: false,
    message: expect.stringContaining("Official ownership claims"),
  });

  // Directory path/label drift must NEVER mention "Official ownership claims".
  const dirDrift = urgiisClosingEvidence(menu([1]), menu([1, 2]), models([1]), {
    makes: 0,
    models: 0,
  });
  expect(dirDrift).toMatchObject({
    kind: "drift",
    repairable: true,
    message: "Literal directory paths or labels changed",
  });
  if (dirDrift.kind === "drift") {
    expect(dirDrift.message).not.toContain("Official ownership claims");
  }
});

test("URG IIS checks 500-card cap before starting repair even when a model is also added on that menu", () => {
  const openingMenu: UrgiisEntry = {
    kind: "menu",
    url: "https://example.com/parts/KIA",
    bytes: 100,
    controls: [{ path: "/parts/KIA/OPTIMA/", label: "OPTIMA", count: 499 }],
  };
  const closingMenu: UrgiisEntry = {
    kind: "menu",
    url: "https://example.com/parts/KIA",
    bytes: 100,
    controls: [
      { path: "/parts/KIA/K5/", label: "K5", count: 1 },
      { path: "/parts/KIA/OPTIMA/", label: "OPTIMA", count: 500 },
    ],
  };
  const entries: UrgiisEntry[] = [
    {
      kind: "model",
      freshness: { kind: "read", readAt: 0 },
      url: "https://example.com/parts/KIA/OPTIMA/",
      bytes: 100,
      records: Array.from({ length: 10 }, () => record),
    },
  ];
  expect(
    urgiisClosingEvidence(openingMenu, closingMenu, entries, {
      makes: 0,
      models: 0,
    }),
  ).toMatchObject({
    kind: "drift",
    repairable: false,
    message: expect.stringContaining("500-card"),
  });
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
  readPage: (
    url: string,
    tenant: UrgiisTenant,
  ) => string | Effect.Effect<string, UrgiisError>,
  options: {
    now?: number;
    previousCursor?: UrgiisCursor;
    store?: ReturnType<typeof IngestionSnapshotStore.memory>;
  } = {},
) {
  const store = options.store ?? IngestionSnapshotStore.memory();
  let cursor = UrgiisCursor.initial(tenants);
  const reads: string[] = [];
  const vehicles: CanonicalVehicle[] = [];
  const warnings: string[] = [];
  for (let chunk = 0; cursor.phase !== "complete" && chunk < 400; chunk++) {
    const result = await Effect.runPromise(
      streamUrgiisInventory({
        tenants,
        startCursor: cursor,
        previousCursor: options.previousCursor,
        now: options.now ?? Date.UTC(2026, 11, 31, 6, 21, 0),
        maxPages: 2,
        loadCensus: async (path) => (await store.load(path)).checkpointState,
        readPage: (url, current) => {
          reads.push(url);
          const reply = readPage(url, current);
          return typeof reply === "string" ? Effect.succeed(reply) : reply;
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
  return { cursor, reads, vehicles, warnings, store };
}

async function runMultiYardCrawl(
  tenants: readonly UrgiisTenant[],
  readPage: (
    url: string,
    tenant: UrgiisTenant,
  ) => string | Effect.Effect<string, UrgiisError>,
  options: {
    now?: number;
    previousCursor?: UrgiisCursor;
    store?: ReturnType<typeof IngestionSnapshotStore.memory>;
  } = {},
) {
  const store = options.store ?? IngestionSnapshotStore.memory();
  let cursor = UrgiisRunCursor.initial(tenants);
  const reads: string[] = [];
  const vehicles: CanonicalVehicle[] = [];
  const warnings: string[] = [];
  for (let chunk = 0; cursor.phase !== "complete" && chunk < 400; chunk++) {
    const result = await Effect.runPromise(
      streamUrgiisRun({
        tenants,
        startCursor: cursor,
        previousCursor: options.previousCursor,
        now: options.now ?? Date.UTC(2026, 11, 31, 6, 21, 0),
        maxPages: 2,
        loadCensus: async (path) => (await store.load(path)).checkpointState,
        readPage: (url, current) => {
          reads.push(url);
          const reply = readPage(url, current);
          return typeof reply === "string" ? Effect.succeed(reply) : reply;
        },
        onBatch: (batch) =>
          Effect.sync(() => {
            vehicles.push(...batch);
          }),
      }),
    );
    warnings.push(...result.warnings);
    const statePath = result.checkpointState
      ? await store.putCheckpointState({
          runId: "test-run",
          source: "urgiis",
          state: result.checkpointState,
        })
      : result.cursor.statePath;
    cursor = UrgiisRunCursor.fromWire(
      UrgiisRunCursor.serialize(
        UrgiisRunCursor.parse({ ...result.cursor, statePath }, tenants),
        tenants,
      ),
      tenants,
    );
  }
  return { cursor, reads, vehicles, warnings, store };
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
  const emptyVanishedPage = `<html><head><title>Parts</title></head><body><script>var urgid = '${yard.urgid}';</script>${yard.ownerClaims.join(" ")}<div id="iiscont">No Results Found. Try Browsing Our Parts Or Search Again</div></body></html>`;

  let makesReads = 0;
  const { cursor, reads, vehicles } = await runCrawl([yard], (url) => {
    const pathname = new URL(url).pathname;
    if (pathname === yard.makesPath) makesReads++;
    if (makesReads >= 2) {
      // Vanished FORD/FIESTA answers HTTP 404; vanished SAAB/93 answers clean explicit empty.
      if (pathname === "/used-parts/FORD/FIESTA") {
        return Effect.fail({
          ...urgiisError("request " + url, "HTTP 404"),
          kind: "missing",
        });
      }
      if (pathname === "/used-parts/SAAB/93") {
        return emptyVanishedPage;
      }
    }
    return (makesReads >= 2 ? after : before).get(pathname) ?? "";
  });

  expect(cursor.completed).toEqual([{ code: "drift-yard", accepted: 16 }]);
  expect(vehicles).toHaveLength(16);
  expect(new Set(vehicles.map((v) => v.vin)).size).toBe(16);
  expect(vehicles.some((v) => v.vin === validVin(300))).toBe(true);
  expect(vehicles.some((v) => v.vin === validVin(150))).toBe(false);
  expect(vehicles.some((v) => v.vin === validVin(200))).toBe(false);
  // Unchanged ACURA/ILX was read only once; removed SAAB menu was NOT fetched during closing;
  // changed FORD menu was kept from the closing sweep (read once in opening, once in closing, once in repeated closing = 3, never redundantly in repair).
  expect(
    reads.filter((u) => new URL(u).pathname === "/used-parts/ACURA/ILX"),
  ).toHaveLength(1);
  expect(
    reads.filter((u) => new URL(u).pathname === "/used-parts/SAAB/"),
  ).toHaveLength(1);
  expect(
    reads.filter((u) => new URL(u).pathname === "/used-parts/FORD/"),
  ).toHaveLength(3);
  // Both vanished models were explicitly checked once during repair.
  expect(
    reads.filter((u) => new URL(u).pathname === "/used-parts/FORD/FIESTA"),
  ).toHaveLength(2);
  expect(
    reads.filter((u) => new URL(u).pathname === "/used-parts/SAAB/93"),
  ).toHaveLength(2);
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
      // Opening (read 1) = v1; closing round 0 (read 2) = v2 (kept for repair without re-fetch);
      // repeated closing (read 3) = v3.
      const active =
        kiaMenuReads <= 1 ? pages1 : kiaMenuReads <= 2 ? pages2 : pages3;
      return active.get(pathname) ?? "";
    },
  );

  expect(kiaMenuReads).toBe(3);
  expect(cursor.completed).toEqual([
    {
      code: "mutating",
      blocked: expect.stringContaining("still changing after self-repair"),
    },
    { code: "healthy", accepted: 3 },
  ]);
  const blockedEntry = cursor.completed[0];
  expect(blockedEntry && "blocked" in blockedEntry).toBe(true);
  if (blockedEntry && "blocked" in blockedEntry) {
    expect(blockedEntry.blocked).toContain(
      "Literal directory paths or labels changed",
    );
    expect(blockedEntry.blocked).not.toContain("Official ownership claims");
    expect(blockedEntry.blocked).not.toContain("tomorrow's fresh tenant crawl");
  }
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

test("regression (P1-2): failed repair reread blocks yard instead of falling back to yesterday's cars and dropping a moved live car", async () => {
  const yard = makeSyntheticTenant("moved-car-yard");
  const day1Time = Date.UTC(2026, 11, 30, 6, 0, 0);
  const day2Time = Date.UTC(2026, 11, 31, 6, 0, 0);

  // Yesterday's accepted census: FOCUS has 5 cars (1..5), F150 has 40 cars (100..139) -> 45 total.
  const day1Pages = buildSyntheticPages(yard, [
    {
      makeSlug: "FORD",
      makeLabel: "FORD",
      modelSlug: "FOCUS",
      modelLabel: "FOCUS",
      count: 5,
      serialStart: 1,
      cards: 5,
    },
    {
      makeSlug: "FORD",
      makeLabel: "FORD",
      modelSlug: "F150",
      modelLabel: "F150",
      count: 40,
      serialStart: 100,
      cards: 40,
    },
  ]);

  const day1 = await runCrawl(
    [yard],
    (url) => day1Pages.get(new URL(url).pathname) ?? "",
    { now: day1Time },
  );
  expect(day1.cursor.completed).toEqual([{ code: yard.code, accepted: 45 }]);

  // Today opening: car 5 moved from FOCUS (now 4 cars: 1..4) to F150 (now 41 cars: 100..139 + car 5).
  // Both models are read cleanly during today's opening.
  const day2OpeningPages = buildSyntheticPages(yard, [
    {
      makeSlug: "FORD",
      makeLabel: "FORD",
      modelSlug: "FOCUS",
      modelLabel: "FOCUS",
      count: 4,
      serialStart: 1,
      cards: 4,
    },
    {
      makeSlug: "FORD",
      makeLabel: "FORD",
      modelSlug: "F150",
      modelLabel: "F150",
      count: 41,
      serialStart: 100,
      cards: 41,
    },
  ]);
  // During closing, F150 grows 41 -> 42 and a new model FORD/BRONCO appears,
  // triggering closing self-repair on F150.
  const day2ClosingPages = buildSyntheticPages(yard, [
    {
      makeSlug: "FORD",
      makeLabel: "FORD",
      modelSlug: "FOCUS",
      modelLabel: "FOCUS",
      count: 4,
      serialStart: 1,
      cards: 4,
    },
    {
      makeSlug: "FORD",
      makeLabel: "FORD",
      modelSlug: "F150",
      modelLabel: "F150",
      count: 42,
      serialStart: 100,
      cards: 42,
    },
    {
      makeSlug: "FORD",
      makeLabel: "FORD",
      modelSlug: "BRONCO",
      modelLabel: "BRONCO",
      count: 1,
      serialStart: 500,
      cards: 1,
    },
  ]);

  let fordMenuReads = 0;
  let f150Reads = 0;
  const day2 = await runCrawl(
    [yard],
    (url) => {
      const pathname = new URL(url).pathname;
      if (pathname === "/used-parts/FORD/") fordMenuReads++;
      if (pathname === "/used-parts/FORD/F150") {
        f150Reads++;
        // Opening read #1 succeeds cleanly with 41 cars; repair rereads (#2, #3, #4) fail HTTP 500!
        if (f150Reads >= 2) {
          return Effect.fail(urgiisError("request " + url, "HTTP 500"));
        }
      }
      const active = fordMenuReads >= 2 ? day2ClosingPages : day2OpeningPages;
      return active.get(pathname) ?? "";
    },
    { now: day2Time, previousCursor: day1.cursor, store: day1.store },
  );

  // F150 got 1 opening read + 3 repair attempts, then BLOCKED instead of deferring yesterday's 40 cars and publishing 44!
  expect(f150Reads).toBe(4);
  expect(day2.vehicles).toHaveLength(0);
  expect(day2.cursor.completed).toEqual([
    {
      code: yard.code,
      blocked: expect.stringContaining("failed during closing self-repair"),
    },
  ]);
});

test("regression (P2-1): vanished model whose page still serves 20 cars blocks yard instead of dropping them", async () => {
  const yard = makeSyntheticTenant("vanished-live-yard");
  const focusSpec: SyntheticModel = {
    makeSlug: "FORD",
    makeLabel: "FORD",
    modelSlug: "FOCUS",
    modelLabel: "FOCUS",
    count: 5,
    serialStart: 1,
    cards: 5,
  };
  const openingSpecs: SyntheticModel[] = [
    focusSpec,
    {
      makeSlug: "FORD",
      makeLabel: "FORD",
      modelSlug: "FIESTA",
      modelLabel: "FIESTA",
      count: 20,
      serialStart: 100,
      cards: 20,
    },
  ];
  const afterSpecs: SyntheticModel[] = [focusSpec];
  const before = buildSyntheticPages(yard, openingSpecs);
  const after = buildSyntheticPages(yard, afterSpecs);

  let fordReads = 0;
  const runResult = await runCrawl([yard], (url) => {
    const pathname = new URL(url).pathname;
    if (pathname === "/used-parts/FORD/") fordReads++;
    if (fordReads >= 2) {
      // Menu dropped FIESTA, but FIESTA's page STILL serves all 20 live cars!
      if (pathname === "/used-parts/FORD/FIESTA") {
        return before.get(pathname) ?? "";
      }
      return after.get(pathname) ?? "";
    }
    return before.get(pathname) ?? "";
  });

  expect(runResult.vehicles).toHaveLength(0);
  expect(runResult.cursor.completed).toEqual([
    {
      code: yard.code,
      blocked: expect.stringContaining(
        "vanished model /used-parts/FORD/FIESTA still serves 20 car(s)",
      ),
    },
  ]);
});

test("regression (P2-2): seller-attributed yard (Lentini) reuses today's seller pages during repair when link, stock, and VIN are unchanged", async () => {
  const yard = makeSyntheticTenant("lentini-synth", {
    attribution: {
      kind: "seller",
      additionalYards: [],
      sellerYards: { NJ11: "lentini-synth" },
      minimumByYard: { "lentini-synth": 1 },
    },
  });

  const makeDetailPage = (stock: string, vin: string) =>
    `<html><head><title>Part</title></head><body><script>var urgid = '${yard.urgid}';</script>${yard.ownerClaims.join(" ")}<div id="iiscont"><input name="stockno" value="${stock}"><input name="yearin" value="2020"><input name="sellingurgid" value="NJ11"><ul><li class="iispartpagevin">VIN: ${vin}</li><li class="iis-lisku">SKU: NJ11001</li></ul></div></body></html>`;

  const ilxSpec: SyntheticModel = {
    makeSlug: "ACURA",
    makeLabel: "ACURA",
    modelSlug: "ILX",
    modelLabel: "ILX",
    count: 3,
    serialStart: 1,
    cards: 3,
  };
  const openingSpecs: SyntheticModel[] = [
    ilxSpec,
    {
      makeSlug: "DODGE",
      makeLabel: "DODGE",
      modelSlug: "DURANGO",
      modelLabel: "DURANGO",
      count: 3,
      serialStart: 100,
      cards: 3,
    },
  ];
  const updatedSpecs: SyntheticModel[] = [
    ilxSpec,
    {
      makeSlug: "DODGE",
      makeLabel: "DODGE",
      modelSlug: "DURANGO",
      modelLabel: "DURANGO",
      count: 2,
      serialStart: 100,
      cards: 2,
    },
    {
      makeSlug: "KIA",
      makeLabel: "KIA",
      modelSlug: "K5",
      modelLabel: "K5",
      count: 1,
      serialStart: 500,
      cards: 1,
    },
  ];

  const before = buildSyntheticPages(yard, openingSpecs);
  const after = buildSyntheticPages(yard, updatedSpecs);
  // Swap car ST101's VIN on the repaired DURANGO page so we prove changed VINs ARE re-fetched
  // while unchanged ST100 (and all 3 ILX cars) reuse today's seller detail page!
  const changedVin101 = validVin(999);
  const repairedDurango = (
    after.get("/used-parts/DODGE/DURANGO") ?? ""
  ).replace(validVin(101), changedVin101);
  after.set("/used-parts/DODGE/DURANGO", repairedDurango);

  const detailByPath = new Map<string, () => string>([
    [
      "/used-parts/ACURA/ILX/ST1/2020",
      () => makeDetailPage("ST1", validVin(1)),
    ],
    [
      "/used-parts/ACURA/ILX/ST2/2020",
      () => makeDetailPage("ST2", validVin(2)),
    ],
    [
      "/used-parts/ACURA/ILX/ST3/2020",
      () => makeDetailPage("ST3", validVin(3)),
    ],
    [
      "/used-parts/DODGE/DURANGO/ST100/2020",
      () => makeDetailPage("ST100", validVin(100)),
    ],
    [
      "/used-parts/DODGE/DURANGO/ST101/2020",
      () =>
        makeDetailPage(
          "ST101",
          makesReads >= 2 ? changedVin101 : validVin(101),
        ),
    ],
    [
      "/used-parts/DODGE/DURANGO/ST102/2020",
      () => makeDetailPage("ST102", validVin(102)),
    ],
    [
      "/used-parts/KIA/K5/ST500/2020",
      () => makeDetailPage("ST500", validVin(500)),
    ],
  ]);

  let makesReads = 0;
  const { cursor, reads, vehicles } = await runCrawl([yard], (url) => {
    const pathname = new URL(url).pathname;
    if (pathname === yard.makesPath) makesReads++;
    const detail = detailByPath.get(pathname);
    if (detail) return detail();
    return (makesReads >= 2 ? after : before).get(pathname) ?? "";
  });

  // Verify repair actually ran (makes read 3+ times: opening, closing round 0, repair, closing round 1).
  expect(
    reads.filter((u) => new URL(u).pathname === yard.makesPath).length,
  ).toBeGreaterThanOrEqual(3);

  expect(cursor.completed).toEqual([{ code: yard.code, accepted: 6 }]);
  expect(vehicles).toHaveLength(6);
  expect(new Set(vehicles.map((v) => v.vin)).size).toBe(6);

  const countReads = (path: string) =>
    reads.filter((u) => new URL(u).pathname === path).length;
  // Unchanged ILX seller pages were read ONLY ONCE (preserved across repair).
  expect(countReads("/used-parts/ACURA/ILX/ST1/2020")).toBe(1);
  expect(countReads("/used-parts/ACURA/ILX/ST2/2020")).toBe(1);
  expect(countReads("/used-parts/ACURA/ILX/ST3/2020")).toBe(1);
  // Unchanged car ST100 inside the repaired DURANGO model also reused today's seller page!
  expect(countReads("/used-parts/DODGE/DURANGO/ST100/2020")).toBe(1);
  // Car ST101 changed VIN on the same link/stock -> seller page WAS re-fetched!
  expect(countReads("/used-parts/DODGE/DURANGO/ST101/2020")).toBe(2);
  // New KIA/K5 car seller page read once.
  expect(countReads("/used-parts/KIA/K5/ST500/2020")).toBe(1);
});

test("regression (500-card cap before repair): menu adding a model while another model crosses 500 blocks immediately", async () => {
  const yard = makeSyntheticTenant("cap-before-repair");
  const opening = buildSyntheticPages(yard, [
    {
      makeSlug: "KIA",
      makeLabel: "KIA",
      modelSlug: "OPTIMA",
      modelLabel: "OPTIMA",
      count: 499,
      serialStart: 1,
      cards: 5,
    },
  ]);
  const closingCap = buildSyntheticPages(yard, [
    {
      makeSlug: "KIA",
      makeLabel: "KIA",
      modelSlug: "K5",
      modelLabel: "K5",
      count: 1,
      serialStart: 100,
      cards: 1,
    },
    {
      makeSlug: "KIA",
      makeLabel: "KIA",
      modelSlug: "OPTIMA",
      modelLabel: "OPTIMA",
      count: 500,
      serialStart: 1,
      cards: 5,
    },
  ]);

  let kiaReads = 0;
  const { cursor, reads, vehicles } = await runCrawl([yard], (url) => {
    const pathname = new URL(url).pathname;
    if (pathname === "/used-parts/KIA/") kiaReads++;
    return (kiaReads >= 2 ? closingCap : opening).get(pathname) ?? "";
  });

  expect(vehicles).toHaveLength(0);
  expect(cursor.completed).toEqual([
    {
      code: yard.code,
      blocked: expect.stringContaining("500-card"),
    },
  ]);
  // Blocked immediately during closing without ever starting repair (makes read only twice: opening + closing).
  expect(
    reads.filter((u) => new URL(u).pathname === yard.makesPath),
  ).toHaveLength(2);
});

test("regression (P1-A): removing FIRST make or MIDDLE make skips removed menu cleanly without cursor request accounting error", async () => {
  const emptyVanishedPage = (yard: UrgiisTenant) =>
    `<html><head><title>Parts</title></head><body><script>var urgid = '${yard.urgid}';</script>${yard.ownerClaims.join(" ")}<div id="iiscont">No Results Found. Try Browsing Our Parts Or Search Again</div></body></html>`;

  const makeThreeSpecs = (): SyntheticModel[] => [
    {
      makeSlug: "ACURA",
      makeLabel: "ACURA",
      modelSlug: "ILX",
      modelLabel: "ILX",
      count: 3,
      serialStart: 1,
      cards: 3,
    },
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
      makeSlug: "SAAB",
      makeLabel: "SAAB",
      modelSlug: "93",
      modelLabel: "93",
      count: 2,
      serialStart: 200,
      cards: 2,
    },
  ];

  // 1. Remove FIRST make (ACURA), leaving FORD and SAAB.
  {
    const yard = makeSyntheticTenant("remove-first-make");
    const openingSpecs = makeThreeSpecs();
    const afterSpecs = openingSpecs.filter((s) => s.makeSlug !== "ACURA");
    const before = buildSyntheticPages(yard, openingSpecs);
    const after = buildSyntheticPages(yard, afterSpecs);
    let makesReads = 0;
    const { cursor, reads, vehicles } = await runCrawl([yard], (url) => {
      const pathname = new URL(url).pathname;
      if (pathname === yard.makesPath) makesReads++;
      if (makesReads >= 2 && pathname === "/used-parts/ACURA/ILX") {
        return emptyVanishedPage(yard);
      }
      return (makesReads >= 2 ? after : before).get(pathname) ?? "";
    });
    expect(cursor.completed).toEqual([{ code: yard.code, accepted: 6 }]);
    expect(vehicles).toHaveLength(6);
    expect(
      reads.filter((u) => new URL(u).pathname === "/used-parts/ACURA/"),
    ).toHaveLength(1);
    expect(
      reads.filter((u) => new URL(u).pathname === "/used-parts/ACURA/ILX"),
    ).toHaveLength(2);
  }

  // 2. Remove MIDDLE make (FORD), leaving ACURA and SAAB.
  {
    const yard = makeSyntheticTenant("remove-middle-make");
    const openingSpecs = makeThreeSpecs();
    const afterSpecs = openingSpecs.filter((s) => s.makeSlug !== "FORD");
    const before = buildSyntheticPages(yard, openingSpecs);
    const after = buildSyntheticPages(yard, afterSpecs);
    let makesReads = 0;
    const { cursor, reads, vehicles } = await runCrawl([yard], (url) => {
      const pathname = new URL(url).pathname;
      if (pathname === yard.makesPath) makesReads++;
      if (makesReads >= 2 && pathname === "/used-parts/FORD/FOCUS") {
        return Effect.fail({
          ...urgiisError("request " + url, "HTTP 404"),
          kind: "missing",
        });
      }
      return (makesReads >= 2 ? after : before).get(pathname) ?? "";
    });
    expect(cursor.completed).toEqual([{ code: yard.code, accepted: 5 }]);
    expect(vehicles).toHaveLength(5);
    expect(
      reads.filter((u) => new URL(u).pathname === "/used-parts/FORD/"),
    ).toHaveLength(1);
    expect(
      reads.filter((u) => new URL(u).pathname === "/used-parts/FORD/FOCUS"),
    ).toHaveLength(2);
  }

  // 3. End-to-end through streamUrgiisRun with drifting yard (removes FIRST + MIDDLE makes) + healthy sibling yard.
  {
    const drifting = makeSyntheticTenant("drifting-multi");
    const healthy = makeSyntheticTenant("healthy-multi");
    const openingSpecs = makeThreeSpecs();
    const afterSpecs = openingSpecs.filter((s) => s.makeSlug === "SAAB");
    const before = buildSyntheticPages(drifting, openingSpecs);
    const after = buildSyntheticPages(drifting, afterSpecs);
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

    let driftingMakesReads = 0;
    const { cursor, reads, vehicles } = await runMultiYardCrawl(
      [drifting, healthy],
      (url, current) => {
        const pathname = new URL(url).pathname;
        if (current.code === healthy.code)
          return healthyPages.get(pathname) ?? "";
        if (pathname === drifting.makesPath) driftingMakesReads++;
        if (
          driftingMakesReads >= 2 &&
          (pathname === "/used-parts/ACURA/ILX" ||
            pathname === "/used-parts/FORD/FOCUS")
        ) {
          return Effect.fail({
            ...urgiisError("request " + url, "HTTP 404"),
            kind: "missing",
          });
        }
        return (driftingMakesReads >= 2 ? after : before).get(pathname) ?? "";
      },
    );

    expect(cursor.phase).toBe("complete");
    expect(cursor.completed).toEqual([
      { code: drifting.code, accepted: 2 },
      { code: healthy.code, accepted: 3 },
    ]);
    expect(vehicles).toHaveLength(5);
    expect(
      reads.filter(
        (u) =>
          u.startsWith(drifting.origin) &&
          new URL(u).pathname === "/used-parts/ACURA/",
      ),
    ).toHaveLength(1);
    expect(
      reads.filter(
        (u) =>
          u.startsWith(drifting.origin) &&
          new URL(u).pathname === "/used-parts/FORD/",
      ),
    ).toHaveLength(1);
  }
});

test("regression (P1-B): seller-attributed yard (Lentini) clears unused repairDetails when last detail page returns 404 three times via streamUrgiisRun", async () => {
  const lentini = makeSyntheticTenant("lentini-missing-detail", {
    attribution: {
      kind: "seller",
      additionalYards: [],
      sellerYards: { NJ11: "lentini-missing-detail" },
      minimumByYard: { "lentini-missing-detail": 1 },
    },
  });
  const healthy = makeSyntheticTenant("healthy-sibling");

  const makeDetailPage = (stock: string, vin: string) =>
    `<html><head><title>Part</title></head><body><script>var urgid = '${lentini.urgid}';</script>${lentini.ownerClaims.join(" ")}<div id="iiscont"><input name="stockno" value="${stock}"><input name="yearin" value="2020"><input name="sellingurgid" value="NJ11"><ul><li class="iispartpagevin">VIN: ${vin}</li><li class="iis-lisku">SKU: NJ11001</li></ul></div></body></html>`;

  const ilxSpec: SyntheticModel = {
    makeSlug: "ACURA",
    makeLabel: "ACURA",
    modelSlug: "ILX",
    modelLabel: "ILX",
    count: 40,
    serialStart: 1,
    cards: 40,
  };
  const openingSpecs: SyntheticModel[] = [
    ilxSpec,
    {
      makeSlug: "DODGE",
      makeLabel: "DODGE",
      modelSlug: "DURANGO",
      modelLabel: "DURANGO",
      count: 2,
      serialStart: 100,
      cards: 2,
    },
  ];
  // Car ST101 sells during repair (leaving an unused repairDetails entry for ST101),
  // and new KIA/K5 car ST500 appears whose detail page returns 404 three times.
  const updatedSpecs: SyntheticModel[] = [
    ilxSpec,
    {
      makeSlug: "DODGE",
      makeLabel: "DODGE",
      modelSlug: "DURANGO",
      modelLabel: "DURANGO",
      count: 1,
      serialStart: 100,
      cards: 1,
    },
    {
      makeSlug: "KIA",
      makeLabel: "KIA",
      modelSlug: "K5",
      modelLabel: "K5",
      count: 1,
      serialStart: 500,
      cards: 1,
    },
  ];

  const before = buildSyntheticPages(lentini, openingSpecs);
  const after = buildSyntheticPages(lentini, updatedSpecs);
  const healthyPages = buildSyntheticPages(healthy, [
    {
      makeSlug: "HONDA",
      makeLabel: "HONDA",
      modelSlug: "CIVIC",
      modelLabel: "CIVIC",
      count: 2,
      serialStart: 700,
      cards: 2,
    },
  ]);

  let lentiniMakesReads = 0;
  let missingDetailReads = 0;
  const { cursor, vehicles } = await runMultiYardCrawl(
    [lentini, healthy],
    (url, current) => {
      const pathname = new URL(url).pathname;
      if (current.code === healthy.code)
        return healthyPages.get(pathname) ?? "";
      if (pathname === lentini.makesPath) lentiniMakesReads++;
      if (pathname === "/used-parts/KIA/K5/ST500/2020") {
        missingDetailReads++;
        return Effect.fail({
          ...urgiisError("request " + url, "HTTP 404"),
          kind: "missing",
        });
      }
      const detailMatch = pathname.match(
        /^\/used-parts\/[^/]+\/[^/]+\/(ST(\d+))\/2020$/,
      );
      if (detailMatch?.[1] && detailMatch[2]) {
        return makeDetailPage(detailMatch[1], validVin(Number(detailMatch[2])));
      }
      return (lentiniMakesReads >= 2 ? after : before).get(pathname) ?? "";
    },
  );

  expect(missingDetailReads).toBe(3);
  expect(cursor.phase).toBe("complete");
  expect(cursor.completed).toEqual([
    { code: lentini.code, accepted: 41 },
    { code: healthy.code, accepted: 2 },
  ]);
  expect(vehicles).toHaveLength(43);
  expect(vehicles.some((v) => v.vin === validVin(101))).toBe(false);
  expect(vehicles.some((v) => v.vin === validVin(500))).toBe(false);
});

test("regression (P3-A): vanished model check retries transient HTTP 500 and missing supplier up to URGIIS_PAGE_ATTEMPTS", async () => {
  const focusSpec: SyntheticModel = {
    makeSlug: "FORD",
    makeLabel: "FORD",
    modelSlug: "FOCUS",
    modelLabel: "FOCUS",
    count: 5,
    serialStart: 1,
    cards: 5,
  };
  const fiestaSpec: SyntheticModel = {
    makeSlug: "FORD",
    makeLabel: "FORD",
    modelSlug: "FIESTA",
    modelLabel: "FIESTA",
    count: 2,
    serialStart: 100,
    cards: 2,
  };

  // 1. Transient HTTP 500 on attempt 1 + missing supplier on attempt 2 + HTTP 404 on attempt 3 -> recovers cleanly!
  {
    const yard = makeSyntheticTenant("vanished-transient-ok");
    const before = buildSyntheticPages(yard, [focusSpec, fiestaSpec]);
    const after = buildSyntheticPages(yard, [focusSpec]);
    const noSupplierPage = `<html><head><title>Retry</title></head><body><div id="iiscont"></div></body></html>`;

    let fordMenuReads = 0;
    let vanishedChecks = 0;
    const { cursor, vehicles } = await runCrawl([yard], (url) => {
      const pathname = new URL(url).pathname;
      if (pathname === "/used-parts/FORD/") fordMenuReads++;
      if (fordMenuReads >= 2 && pathname === "/used-parts/FORD/FIESTA") {
        vanishedChecks++;
        if (vanishedChecks === 1) {
          return Effect.fail(urgiisError("request " + url, "HTTP 500"));
        }
        if (vanishedChecks === 2) {
          return noSupplierPage;
        }
        return Effect.fail({
          ...urgiisError("request " + url, "HTTP 404"),
          kind: "missing",
        });
      }
      return (fordMenuReads >= 2 ? after : before).get(pathname) ?? "";
    });

    expect(vanishedChecks).toBe(3);
    expect(cursor.completed).toEqual([{ code: yard.code, accepted: 5 }]);
    expect(vehicles).toHaveLength(5);
  }

  // 2. Three consecutive HTTP 500s on a vanished model check exhaust attempts and block cleanly.
  {
    const yard = makeSyntheticTenant("vanished-transient-exhausted");
    const before = buildSyntheticPages(yard, [focusSpec, fiestaSpec]);
    const after = buildSyntheticPages(yard, [focusSpec]);

    let fordMenuReads = 0;
    let vanishedChecks = 0;
    const { cursor, vehicles } = await runCrawl([yard], (url) => {
      const pathname = new URL(url).pathname;
      if (pathname === "/used-parts/FORD/") fordMenuReads++;
      if (fordMenuReads >= 2 && pathname === "/used-parts/FORD/FIESTA") {
        vanishedChecks++;
        return Effect.fail(urgiisError("request " + url, "HTTP 500"));
      }
      return (fordMenuReads >= 2 ? after : before).get(pathname) ?? "";
    });

    expect(vanishedChecks).toBe(3);
    expect(vehicles).toHaveLength(0);
    expect(cursor.completed).toEqual([
      {
        code: yard.code,
        blocked: expect.stringContaining(
          "vanished model /used-parts/FORD/FIESTA check failed in 3 separate chunks",
        ),
      },
    ]);
  }
});
