import { afterEach, expect, test } from "bun:test";
import { Effect, Either } from "effect";
import { UrgiisEntrySchema, urgiisFingerprint } from "./urgiis-traversal";
import { UrgiisCursor, URGIIS_MAX_CURSOR_BYTES } from "./urgiis-cursor";
import {
  hasAnyBoatYardOpened,
  streamUrgiisInventory,
  streamUrgiisInventoryFromProvider,
  type UrgiisStreamResult,
} from "./urgiis-connector";
import { runWithQueuedHost } from "./provider-host-test-support";
import { urgiisError } from "./urgiis-client";
import { urgiisSnapshot, validateUrgiisSnapshot } from "./urgiis-snapshot";
import type { UrgiisTenant } from "./urgiis-tenant";
import { iisCards, iisDirectory } from "./urgiis-catalog";
import {
  ProviderCapacityDeferred,
  ProviderChunkClock,
} from "./provider-chunk-clock";

const tenant: UrgiisTenant = {
  code: "fixture",
  origin: "https://example.com",
  urgid: "AA01",
  pathStyle: "parts",
  makesPath: "/parts/makes/",
  arrivalsPath: "/recent-arrivals/",
  ownerPath: "/",
  ownerClaims: ["Test Yard", "123 Main St"],
  cookie: null,
  pacingMs: 2200,
  requestTimeoutMs: 40_000,
  minimumInventory: 1,
  photoCodes: ["aa01"],
  skipBlankVin: false,
  placeholderStocks: [],
  attribution: { kind: "site" },
  yard: {
    source: "urgiis",
    code: "fixture",
    name: "Test Yard",
    operator: "Test Yard",
    address: "123 Main St",
    city: "Test City",
    state: "MA",
    postalCode: "01001",
    lat: 42,
    lng: -71,
    phone: null,
    email: null,
    websiteUrl: "https://example.com/",
  },
};
const make = { path: "/parts/ACURA", label: "ACURA", count: 1 };
const model = { path: "/parts/ACURA/ILX/", label: "ILX", count: 1 };
const document = (body: string) =>
  `<html><head><title>Recent Arrivals</title></head><body><script>var urgid = 'AA01';</script>Test Yard 123 Main St<div id="iiscont">${body}</div></body></html>`;
const link = (path: string, label: string, count: number) =>
  `<a href="${path}">${label}<span class="badge">${count}</span></a>`;
const makes = document(
  `<div class="iisMakesMenu">${link(make.path, make.label, 1)}</div>`,
);
const menu = document(
  `<div id="menumodellist">${link(model.path, model.label, 1)}</div>`,
);
const card = (vin = "19UDE2F70GA016398", year = "2016", stock = "JC8438") =>
  `<div class="card-price"><div class="card-img"><img src="https://da8h1v3w8q6n5.cloudfront.net/aa01/images/${stock}/a.jpg"></div><div class="car-details"><b>Stock:</b>${stock}<br><b>Year:</b>${year}<br><b>Make/Model:</b>ACURA ILX<br><b>VIN:</b>${vin}<br></div><a href="/parts/ACURA/ILX/${stock}/${year}">See Parts</a><button data-vehicle="${year} ACURA ILX - VIN ${vin}">Inquire</button></div>`;
const page = document(`<div class="card-deck">${card()}</div>`);
const responses = [
  document(""),
  makes,
  document("No Results Found. Try Browsing Our Parts Or Search Again"),
  menu,
  page,
  document(""),
  makes,
  menu,
];

test("URG used-parts make directories use their canonical trailing slash", () => {
  const site = { ...tenant, pathStyle: "used-parts" as const };
  const raw = makes.replaceAll("/parts/", "/used-parts/");
  expect(iisDirectory(raw, site)).toEqual([
    { ...make, path: "/used-parts/ACURA/" },
  ]);
  expect(iisDirectory(makes, tenant)).toEqual([make]);
});

test("URG IIS recognizes See Photos & Parts donor links alongside See Parts", () => {
  const photosAndParts = page.replace("See Parts", "See Photos &#038; Parts");
  expect(iisCards(photosAndParts, tenant).records[0]?.destinations).toEqual([
    "https://example.com/parts/ACURA/ILX/JC8438/2016",
  ]);
});

test("URG IIS accepts known arrivals titles and rejects unknown variants", () => {
  for (const title of [
    "Recent Arrivals",
    "Latest Arrivals",
    "Latest Used Auto Parts Arrivals",
    "Latest Used Auto Parts Arrivals | A-Z Auto Parts",
  ]) {
    expect(
      iisCards(page.replace("Recent Arrivals", title), tenant, "arrivals")
        .records,
    ).toHaveLength(1);
  }
  for (const title of [
    "Used Auto Parts",
    "Latest Used Auto Parts Arrivals | Unknown Yard",
    "Latest Retail Auto Sales Arrivals",
  ]) {
    expect(() =>
      iisCards(page.replace("Recent Arrivals", title), tenant, "arrivals"),
    ).toThrow("IIS native arrivals title is missing or changed");
  }
});

test("URG IIS publishes observed donors through one-car badge additions and removals", async () => {
  for (const [openingCount, closingCount] of [
    [1, 2],
    [2, 1],
    [1, 4],
  ]) {
    let reads = 0;
    let batches = 0;
    let cursor = UrgiisCursor.initial([tenant]);
    while (cursor.phase !== "complete") {
      const result = await Effect.runPromise(
        streamUrgiisInventory({
          tenants: [tenant],
          startCursor: cursor,
          maxPages: 1,
          readPage: () => {
            const index = reads++;
            return Effect.succeed(
              (responses[index] ?? "").replace(
                ">1<",
                `>${index < 5 ? openingCount : closingCount}<`,
              ),
            );
          },
          onBatch: (vehicles) =>
            Effect.sync(() => {
              expect(vehicles.map((v) => v.vin)).toEqual(["19UDE2F70GA016398"]);
              batches++;
            }),
        }),
      );
      expect(result.errors).toEqual([]);
      cursor = UrgiisCursor.fromWire(
        UrgiisCursor.serialize(result.cursor, [tenant]),
        [tenant],
      );
    }
    expect(reads).toBe(8);
    expect(batches).toBe(1);
  }
});

test("URG IIS resumes tenants, requires closing evidence, and never refetches a complete cursor", async () => {
  let reads = 0;
  let batches = 0;
  let cursor = UrgiisCursor.initial([tenant]);
  const urls = [
    "/",
    "/parts/makes/",
    "/recent-arrivals/",
    make.path,
    model.path,
    "/",
    "/parts/makes/",
    make.path,
  ];
  const reader = (url: string) => {
    expect(url).toBe(tenant.origin + urls[reads]);
    const raw = responses[reads++];
    return raw
      ? Effect.succeed(raw)
      : Effect.fail(urgiisError("fixture", "Unexpected request"));
  };
  while (cursor.phase !== "complete") {
    const result = await Effect.runPromise(
      streamUrgiisInventory({
        tenants: [tenant],
        startCursor: cursor,
        maxPages: 1,
        readPage: reader,
        onBatch: (vs) =>
          Effect.sync(() => {
            expect(reads).toBe(8);
            expect(vs).toHaveLength(1);
            expect(vs[0]?.stateAbbr).toBe("MA");
            batches++;
          }),
      }),
    );
    cursor = UrgiisCursor.fromWire(
      UrgiisCursor.serialize(result.cursor, [tenant]),
      [tenant],
    );
  }
  expect(batches).toBe(1);
  expect(reads).toBe(8);
  await Effect.runPromise(
    streamUrgiisInventory({
      tenants: [tenant],
      startCursor: cursor,
      readPage: reader,
      onBatch: () =>
        Effect.sync(() => {
          batches++;
        }),
    }),
  );
  expect(batches).toBe(1);
  expect(reads).toBe(8);
});

test("URG IIS resumes a transient model failure from the saved frontier before emitting", async () => {
  let reads = 0;
  let batches = 0;
  let cursor = UrgiisCursor.initial([tenant]);
  const run = (failModel: boolean) =>
    Effect.runPromise(
      streamUrgiisInventory({
        tenants: [tenant],
        startCursor: cursor,
        maxPages: 1,
        readPage: (url) => {
          if (failModel) {
            expect(url).toBe(tenant.origin + model.path);
            return Effect.fail(urgiisError("request/body " + url, "HTTP500"));
          }
          const raw = responses[reads++];
          return raw
            ? Effect.succeed(raw)
            : Effect.fail(urgiisError("fixture", "Unexpected request"));
        },
        onBatch: (vehicles) =>
          Effect.sync(() => {
            expect(reads).toBe(responses.length);
            expect(vehicles.map((v) => v.vin)).toEqual(["19UDE2F70GA016398"]);
            batches++;
          }),
      }),
    );
  while (reads < 4) cursor = (await run(false)).cursor;
  const saved = cursor;
  const failed = await run(true);
  expect(failed.status).toBe("paused");
  if (failed.cursor.phase !== "opening" || saved.phase !== "opening")
    throw new Error("Expected the opening model frontier");
  expect(failed.cursor.failedReads).toEqual({
    url: tenant.origin + model.path,
    attempts: 1,
  });
  expect(failed.cursor.entries).toEqual(saved.entries);
  expect(batches).toBe(0);
  cursor = UrgiisCursor.fromWire(
    UrgiisCursor.serialize(failed.cursor, [tenant]),
    [tenant],
  );
  while (cursor.phase !== "complete") cursor = (await run(false)).cursor;
  expect(reads).toBe(responses.length);
  expect(batches).toBe(1);
});

test("URG IIS accumulates model badge drift across resumed closing menus, repairs once, and blocks if still changing", async () => {
  const secondModelPath = "/parts/OTHER/ILX/";
  const makesBoth = makes.replace(
    "</div>",
    `${link("/parts/OTHER", "OTHER", 1)}</div>`,
  );
  const otherMenu = menu.replaceAll("/parts/ACURA", "/parts/OTHER");
  const otherPage = page.replaceAll("/parts/ACURA/ILX/", secondModelPath);
  const fixture = [
    document(""),
    makesBoth,
    responses[2] ?? "",
    menu,
    otherMenu,
    page,
    otherPage,
    // Closing round 0: both menus grew by 2 -> total model drift 4 > limit 3
    document(""),
    makesBoth,
    menu.replace(">1<", ">3<"),
    otherMenu.replace(">1<", ">3<"),
    // Self-repair round 1: makes + 2 changed menus + 2 changed models
    makesBoth.replaceAll(">1<", ">3<"),
    menu.replace(">1<", ">3<"),
    otherMenu.replace(">1<", ">3<"),
    page,
    otherPage,
    // Repeated closing check: badges drift again (3 -> 5 each, total 4 > 3)
    document(""),
    makesBoth.replaceAll(">1<", ">3<"),
    menu.replace(">1<", ">5<"),
    otherMenu.replace(">1<", ">5<"),
  ];
  let reads = 0;
  let batches = 0;
  let cursor = UrgiisCursor.initial([tenant]);
  while (cursor.phase !== "complete") {
    const result = await Effect.runPromise(
      streamUrgiisInventory({
        tenants: [tenant],
        startCursor: cursor,
        maxPages: 1,
        readPage: () => Effect.succeed(fixture[reads++] ?? ""),
        onBatch: () =>
          Effect.sync(() => {
            batches++;
          }),
      }),
    );
    if (result.status === "failed") throw new Error(result.errors.join("; "));
    if (result.cursor.phase === "complete")
      expect(result.pagesProcessed).toBe(1);
    cursor = UrgiisCursor.fromWire(
      UrgiisCursor.serialize(result.cursor, [tenant]),
      [tenant],
    );
  }
  expect(cursor.completed).toEqual([
    {
      code: tenant.code,
      blocked: expect.stringContaining(
        "still changing after self-repair): models badges changed by 4",
      ),
    },
  ]);
  expect(reads).toBe(fixture.length);
  expect(batches).toBe(0);
});
test("URG IIS blocks immediately on ownership change and 500-card cap, and blocks directory/badge drift that persists past self-repair", async () => {
  for (const [changedIndex, changed] of [
    [5, document("").replace("123 Main St", "456 Other St")],
    [4, document(`<div class="card-deck">${card().repeat(500)}</div>`)],
  ] as const) {
    let reads = 0;
    let batches = 0;
    let cursor = UrgiisCursor.initial([tenant]);
    while (cursor.phase !== "complete") {
      const result = await Effect.runPromise(
        streamUrgiisInventory({
          tenants: [tenant],
          startCursor: cursor,
          maxPages: 3,
          readPage: () => {
            const index = reads++;
            return Effect.succeed(
              index === changedIndex ? changed : (responses[index] ?? ""),
            );
          },
          onBatch: () =>
            Effect.sync(() => {
              batches++;
            }),
        }),
      );
      if (result.status === "failed") throw new Error(result.errors.join("; "));
      cursor = result.cursor;
    }
    expect(cursor.completed).toEqual([
      { code: tenant.code, blocked: expect.any(String) },
    ]);
    expect(batches).toBe(0);
    expect(reads).toBe(changedIndex + 1);
  }
  for (const [kind, firstDrift, secondDrift] of [
    [
      "makes",
      makes.replace(">ACURA<", ">Acura<"),
      makes.replace(">ACURA<", ">ACURA2<"),
    ],
    ["makes", makes.replace(">1<", ">5<"), makes.replace(">1<", ">9<")],
    ["menu", menu.replace(">1<", ">5<"), menu.replace(">1<", ">9<")],
    [
      "menu",
      menu.replace(model.label, "OTHER"),
      menu.replace(model.label, "OTHER2"),
    ],
  ] as const) {
    let makesReads = 0;
    let menuReads = 0;
    let batches = 0;
    let cursor = UrgiisCursor.initial([tenant]);
    while (cursor.phase !== "complete") {
      const result = await Effect.runPromise(
        streamUrgiisInventory({
          tenants: [tenant],
          startCursor: cursor,
          maxPages: 3,
          readPage: (url) => {
            const pathname = new URL(url).pathname;
            if (pathname === tenant.ownerPath)
              return Effect.succeed(document(""));
            if (pathname === tenant.arrivalsPath)
              return Effect.succeed(responses[2] ?? "");
            if (pathname === tenant.makesPath) {
              makesReads++;
              if (kind !== "makes") return Effect.succeed(makes);
              if (makesReads === 1) return Effect.succeed(makes);
              if (makesReads <= 3) return Effect.succeed(firstDrift);
              return Effect.succeed(secondDrift);
            }
            if (pathname === "/parts/ACURA") {
              menuReads++;
              if (kind !== "menu") return Effect.succeed(menu);
              if (menuReads === 1) return Effect.succeed(menu);
              if (menuReads <= 3) return Effect.succeed(firstDrift);
              return Effect.succeed(secondDrift);
            }
            return Effect.succeed(page);
          },
          onBatch: () =>
            Effect.sync(() => {
              batches++;
            }),
        }),
      );
      if (result.status === "failed") throw new Error(result.errors.join("; "));
      cursor = result.cursor;
    }
    expect(cursor.completed).toEqual([
      {
        code: tenant.code,
        blocked: expect.stringContaining("still changing after self-repair"),
      },
    ]);
    expect(batches).toBe(0);
  }
  expect(() =>
    iisCards(page.replaceAll("'AA01'", "'FOREIGN'"), tenant),
  ).toThrow("supplier");
  const cursor = UrgiisCursor.initial([tenant]);
  expect(() =>
    UrgiisCursor.parse({ ...cursor, scope: "changed" }, [tenant]),
  ).toThrow();
  expect(() =>
    UrgiisCursor.parse(cursor, [{ ...tenant, urgid: "OTHER" }]),
  ).toThrow();
  expect(() =>
    iisDirectory(
      makes.replace("/parts/ACURA", "https://evil.example/parts/ACURA"),
      tenant,
    ),
  ).toThrow();
});
test("URG IIS quarantines VIN/destination contradictions and enforces the ten-percent rejection guard", () => {
  const records = iisCards(page, tenant).records;
  const original = records[0];
  if (!original) throw new Error("missing fixture donor");
  const pages = [
    {
      make,
      model,
      records: [original, { ...original, years: ["2015"] }],
    },
  ];
  const snapshot = urgiisSnapshot(pages, tenant);
  expect(snapshot.vehicles).toHaveLength(0);
  expect(snapshot.accounting.recordsRejected).toBe(2);
  expect(snapshot.observedVins).toContain("19UDE2F70GA016398");
  expect(() => validateUrgiisSnapshot(snapshot, tenant)).toThrow("admission");
});
test("URG IIS excludes only configured blank-VIN placeholders and foreign or unassignable network cards", () => {
  const records = iisCards(page, tenant).records;
  const original = records[0];
  if (!original) throw new Error("missing fixture donor");
  const rows = [
    original,
    { ...original, vins: [""], inquiries: [] },
    {
      ...original,
      image: "https://da8h1v3w8q6n5.cloudfront.net/other/images/x.jpg",
    },
    { ...original, image: null },
  ];
  const snapshot = urgiisSnapshot([{ make, model, records: rows }], {
    ...tenant,
    skipBlankVin: true,
    photoCodes: ["aa01"],
    attribution: { kind: "photo" },
  });
  expect(snapshot.vehicles).toHaveLength(1);
  expect(snapshot.accounting.recordsExcluded).toBe(3);
  expect(snapshot.accounting.recordsRejected).toBe(0);
  const numeric = urgiisSnapshot(
    [
      {
        make,
        model,
        records: [{ ...original, stock: "12345", vins: [""], inquiries: [] }],
      },
    ],
    tenant,
  );
  expect(numeric.accounting.recordsExcluded).toBe(0);
  expect(numeric.accounting.recordsRejected).toBe(1);
});

test("URG IIS refuses shared supplier photos on a qualified single-yard catalog", () => {
  const records = iisCards(page, tenant).records.map((record) => ({
    ...record,
    image: "https://da8h1v3w8q6n5.cloudfront.net/foreign/images/a.jpg",
  }));
  expect(() => urgiisSnapshot([{ make, model, records }], tenant)).toThrow(
    "unexpected supplier",
  );
});

test("URG IIS excludes qualified part bins without hiding identifiable or numeric-stock donors", () => {
  const original = iisCards(page, tenant).records[0];
  if (!original) throw new Error("missing donor fixture");
  const snapshot = urgiisSnapshot(
    [
      {
        make,
        model,
        records: [
          { ...original, stock: "166C", vins: [""], inquiries: [], image: "" },
          {
            ...original,
            stock: "123456",
            vins: [""],
            inquiries: [],
            image: "",
          },
          { ...original, stock: "166C" },
        ],
      },
    ],
    { ...tenant, placeholderStocks: ["166C"] },
  );
  expect(snapshot.accounting.recordsExcluded).toBe(1);
  expect(snapshot.accounting.recordsRejected).toBe(2);
});

test("URG IIS preserves the completed tenant prefix across yard boundaries", async () => {
  const second: UrgiisTenant = {
    ...tenant,
    code: "second",
    yard: { ...tenant.yard, code: "second" },
  };
  const tenants = [tenant, second];
  let cursor = UrgiisCursor.initial(tenants);
  let censusState: unknown;
  const emitted: string[] = [];
  let reads = 0;
  while (cursor.phase !== "complete") {
    const result = await Effect.runPromise(
      streamUrgiisInventory({
        tenants,
        censusState,
        startCursor: cursor,
        maxPages: 3,
        readPage: () =>
          Effect.succeed(responses[reads++ % responses.length] ?? ""),
        onBatch: (vehicles) =>
          Effect.sync(() => {
            emitted.push(...vehicles.map((v) => v.locationCode));
          }),
      }),
    );
    cursor = UrgiisCursor.fromWire(
      UrgiisCursor.serialize(result.cursor, tenants),
      tenants,
    );
    censusState = result.checkpointState ?? censusState;
    if (emitted.length === 1) {
      expect(cursor.completed).toEqual([{ code: "fixture", accepted: 1 }]);
      expect(cursor.phase).not.toBe("complete");
    }
  }
  expect(emitted).toEqual(["fixture", "second"]);
  expect(reads).toBe(16);
  expect(cursor.completed).toEqual([
    { code: "fixture", accepted: 1 },
    { code: "second", accepted: 1 },
  ]);
});

test("URG IIS refuses an empty model at the known native cap boundary", async () => {
  let reads = 0;
  let emitted = false;
  let cursor = UrgiisCursor.initial([tenant]);
  const capped = [
    document(""),
    makes,
    document("No Results Found. Try Browsing Our Parts Or Search Again"),
    menu.replace(">1<", ">500<"),
    document("No Results Found. Try Browsing Our Parts Or Search Again"),
  ];
  while (cursor.phase !== "complete") {
    const result = await Effect.runPromise(
      streamUrgiisInventory({
        tenants: [tenant],
        startCursor: cursor,
        maxPages: 3,
        readPage: () => Effect.succeed(capped[reads++] ?? ""),
        onBatch: () =>
          Effect.sync(() => {
            emitted = true;
          }),
      }),
    );
    cursor = result.cursor;
  }
  expect(cursor.completed).toEqual([
    {
      code: tenant.code,
      blocked: expect.stringContaining("explicit empty result"),
    },
  ]);
  expect(reads).toBe(5);
  expect(emitted).toBe(false);
});

test("URG IIS enforces rejection and duplicate limits independently of floors and exclusions", () => {
  const make = { path: "/parts/FORD", label: "FORD", count: 10 };
  const model = { path: "/parts/FORD/MUSTANG/", label: "MUSTANG", count: 10 };
  const donors = Array.from({ length: 9 }, (_, i) => ({
    years: ["1965"],
    titles: ["FORD MUSTANG"],
    vins: [`5F07C${100000 + i}`],
    inquiries: [],
    destinations: [`https://example.com/parts/FORD/MUSTANG/C${i}/1965`],
    stock: `C${i}`,
    image: null,
    date: null,
  }));
  const original = donors[0];
  if (!original) throw new Error("Missing serial fixture");
  const invalid = {
    ...original,
    vins: [""],
    stock: "bad",
    destinations: ["https://example.com/parts/FORD/MUSTANG/bad/1965"],
  };
  const snapshot = (records: typeof donors) =>
    urgiisSnapshot([{ make, model, records }], {
      ...tenant,
      placeholderStocks: ["166C"],
    });
  const boundary = snapshot([...donors, invalid]);
  expect(boundary.vehicles).toHaveLength(9);
  expect(boundary.accounting.recordsRejected).toBe(1);
  expect(() => validateUrgiisSnapshot(boundary, tenant)).not.toThrow();
  const bins = Array.from({ length: 100 }, () => ({
    ...invalid,
    stock: "166C",
  }));
  const rejected = snapshot([...donors, invalid, invalid, ...bins]);
  expect(rejected.accounting.recordsExcluded).toBe(100);
  expect(() => validateUrgiisSnapshot(rejected, tenant)).toThrow("admission");
  const duplicated = snapshot([
    ...donors,
    original,
    original,
    original,
    original,
  ]);
  expect(duplicated.accounting.duplicateVehicles).toBe(4);
  expect(() => validateUrgiisSnapshot(duplicated, tenant)).toThrow("admission");
});

test("URG IIS cannot qualify an arrivals window without admitted own-yard model donors", () => {
  const arrivals = iisCards(page, tenant).records;
  const snapshot = urgiisSnapshot(
    [{ make, model, records: [] }],
    tenant,
    new Map(),
    arrivals,
  );
  expect(snapshot.vehicles).toHaveLength(1);
  expect(snapshot.modeledVehicles).toBe(0);
  expect(() => validateUrgiisSnapshot(snapshot, tenant)).toThrow(
    "0 from model pages",
  );
});

test("URG IIS retries an ordinary badged empty and blocks its cold tenant", async () => {
  let cursor = UrgiisCursor.initial([tenant]);
  let modelReads = 0;
  let published = false;
  while (cursor.phase !== "complete") {
    const result = await Effect.runPromise(
      streamUrgiisInventory({
        tenants: [tenant],
        startCursor: cursor,
        maxPages: 1,
        readPage: (url) => {
          if (url === tenant.origin + model.path) {
            modelReads++;
            return Effect.succeed(
              document(
                "No Results Found. Try Browsing Our Parts Or Search Again",
              ),
            );
          }
          const index = responses.findIndex(
            (_, i) =>
              [
                tenant.origin + tenant.ownerPath,
                tenant.origin + tenant.makesPath,
                tenant.origin + tenant.arrivalsPath,
                tenant.origin + make.path,
              ][i] === url,
          );
          return Effect.succeed(
            index === 3
              ? menu.replace(">1<", ">91<")
              : (responses[index] ?? ""),
          );
        },
        onBatch: () =>
          Effect.sync(() => {
            published = true;
          }),
      }),
    );
    cursor = result.cursor;
  }
  expect(modelReads).toBe(2);
  expect(cursor.completed[0]).toMatchObject({
    blocked: expect.stringContaining("later retry"),
  });
  expect(published).toBe(false);
});

test("arrivals-only donors link to the page that displays them; modeled donors keep their native detail", () => {
  const modeled = iisCards(page, tenant).records;
  const arrivals = iisCards(
    document(card("19UDE2F70GA016398", "2016", "ARRIVAL")),
    tenant,
    "arrivals",
  ).records;
  const snapshot = urgiisSnapshot(
    [{ make, model, records: modeled }],
    tenant,
    new Map(),
    arrivals,
  );
  // Conflicting stocks for the same VIN quarantine both claims, even with a fallback URL.
  expect(snapshot.vehicles).toHaveLength(0);
  const only = urgiisSnapshot([], tenant, new Map(), modeled);
  expect(only.vehicles[0]?.detailsUrl).toBe(
    tenant.origin + tenant.arrivalsPath,
  );
  const both = urgiisSnapshot(
    [{ make, model, records: modeled }],
    tenant,
    new Map(),
    modeled,
  );
  expect(both.vehicles[0]?.detailsUrl).toBe(
    tenant.origin + "/parts/ACURA/ILX/JC8438/2016",
  );
});

test("URG IIS checkpoints Retry-After without advancing or requesting during the durable wait", async () => {
  let reads = 0;
  const result = await Effect.runPromise(
    streamUrgiisInventory({
      tenants: [tenant],
      now: 1000,
      readPage: () => {
        reads++;
        return Effect.fail({
          ...urgiisError("request", "HTTP429"),
          kind: "blocked" as const,
          status: 429 as const,
          retryAfterMs: 3600_000,
        });
      },
      onBatch: () => Effect.die("Blocked tenant must not publish"),
    }),
  );
  expect(result.status).toBe("paused");
  expect(result.warnings.join(" ")).toContain("HTTP429");
  expect(result.cursor.retryAt).toBe(3_601_000);
  expect(reads).toBe(1);
  const resumed = await Effect.runPromise(
    streamUrgiisInventory({
      tenants: [tenant],
      now: 2000,
      startCursor: UrgiisCursor.fromWire(
        UrgiisCursor.serialize(result.cursor, [tenant]),
        [tenant],
      ),
      readPage: () => Effect.die("Must honor the saved provider cooldown"),
      onBatch: () => Effect.die("Must not publish during a provider cooldown"),
    }),
  );
  expect(resumed.status).toBe("paused");
  expect(resumed.pagesProcessed).toBe(0);
  expect(resumed.cursor.retryAt).toBe(3_601_000);
});

test("URG IIS rejects a legacy checkpoint containing a badged empty model", async () => {
  let cursor = UrgiisCursor.initial([tenant]);
  let reads = 0;
  for (let i = 0; i < 4; i++) {
    cursor = (
      await Effect.runPromise(
        streamUrgiisInventory({
          tenants: [tenant],
          startCursor: cursor,
          maxPages: 1,
          now: 1000,
          readPage: () => Effect.succeed(responses[reads++] ?? ""),
          onBatch: () => Effect.die("Cannot publish an incomplete graph"),
        }),
      )
    ).cursor;
  }
  if (cursor.phase !== "opening") throw new Error("Expected a model frontier");
  expect(() =>
    UrgiisCursor.checkpoint(
      {
        ...cursor,
        entries: [
          ...cursor.entries.map((e) =>
            e.kind === "menu"
              ? { ...e, controls: [{ ...model, count: 91 }] }
              : e,
          ),
          {
            kind: "model",
            url: tenant.origin + model.path,
            records: [],
            bytes: 1,
            freshness: { kind: "read", readAt: 1000 },
          },
        ],
        requests: cursor.requests + 1,
        phase: "closing",
      },
      [tenant],
    ),
  ).toThrow("incomplete badged empty model");
});

test("URG IIS reserves the last chunk before its one-day run deadline", async () => {
  const initial = UrgiisCursor.initial([tenant]);
  const cursor = UrgiisCursor.checkpoint(
    { ...initial, startedAt: 1000, asOf: 1000 },
    [tenant],
  );
  const result = await Effect.runPromise(
    streamUrgiisInventory({
      tenants: [tenant],
      startCursor: cursor,
      now: 1000 + 24 * 3600_000 - 8 * 60_000,
      readPage: () =>
        Effect.die("A run past its deadline must not make requests"),
      onBatch: () => Effect.die("A run past its deadline must not publish"),
    }),
  );
  expect(result.status).toBe("failed");
  expect(result.pagesProcessed).toBe(0);
  expect(result.errors.join(" ")).toContain("one-day deadline");
});

for (const status of [403, 429] as const) {
  test(`URG IIS blocks only the tenant on HTTP${status} without a Retry-After`, async () => {
    let reads = 0;
    const result = await Effect.runPromise(
      streamUrgiisInventory({
        tenants: [tenant],
        readPage: () => {
          reads++;
          return Effect.fail({
            ...urgiisError("request", `HTTP${status}`),
            kind: "blocked" as const,
            status,
            retryAfterMs: 0,
          });
        },
        onBatch: () => Effect.die("A blocked tenant cannot publish"),
      }),
    );
    expect(result.status).toBe("complete");
    expect(result.cursor.completed).toEqual([
      { code: tenant.code, blocked: expect.stringContaining(`HTTP${status}`) },
    ]);
    expect(reads).toBe(1);
    expect(result.pagesProcessed).toBe(1);
  });
}

test("URG checkpoint reuse accepts only identical immutable validated evidence", () => {
  const cursor = UrgiisCursor.initial([tenant]);
  expect(Object.isFrozen(cursor)).toBe(true);
  expect(UrgiisCursor.parse(cursor, [tenant])).toBe(cursor);
  const entry = UrgiisEntrySchema.parse({
    kind: "model",
    url: tenant.origin + model.path,
    bytes: 1,
    records: iisCards(page, tenant).records,
    freshness: { kind: "read", readAt: 0 },
  });
  expect(UrgiisEntrySchema.parse(entry)).toBe(entry);
  expect(Object.isFrozen(entry)).toBe(true);
  if (entry.kind !== "model") throw new Error("Expected model entry");
  expect(Object.isFrozen(entry.records[0]?.vins)).toBe(true);
  const changed: unknown = {
    ...entry,
    records: [{ ...entry.records[0], vins: [123] }],
  };
  expect(() => UrgiisEntrySchema.parse(changed)).toThrow();
  expect(() =>
    UrgiisCursor.parse({ ...cursor, requests: 1 }, [tenant]),
  ).toThrow("checksum changed");
  expect(() =>
    UrgiisCursor.parse(cursor, [{ ...tenant, ownerClaims: ["Changed owner"] }]),
  ).toThrow("qualification changed");
});

test("URG fingerprint preserves existing Unicode checkpoint checksums", () => {
  expect(urgiisFingerprint({ name: "A😀Z", value: 12 })).toBe("c32354ba");
});

test("URG entry receipts preserve legacy cursors and bind changed donor evidence", async () => {
  let cursor = UrgiisCursor.initial([tenant]);
  let reads = 0;
  while (reads < 5) {
    const result = await Effect.runPromise(
      streamUrgiisInventory({
        tenants: [tenant],
        startCursor: cursor,
        maxPages: 1,
        readPage: () => Effect.succeed(responses[reads++] ?? ""),
        onBatch: () => Effect.die("Unclosed census emitted"),
      }),
    );
    cursor = result.cursor;
  }
  if (cursor.phase === "complete") throw new Error("Expected working cursor");
  const { checksum, ...state } = cursor;
  expect(checksum).toStartWith("e1-");
  const legacy = {
    ...state,
    checksum: urgiisFingerprint({ ...state, statePath: undefined }),
  };
  expect(UrgiisCursor.fromWire(JSON.stringify(legacy), [tenant])).toEqual(
    cursor,
  );
  const changed = {
    ...cursor,
    entries: cursor.entries.map((entry) =>
      entry.kind === "model"
        ? {
            ...entry,
            records: entry.records.map((record) => ({
              ...record,
              vins: ["1HGCM82633A004352"],
            })),
          }
        : entry,
    ),
  };
  expect(() => UrgiisCursor.parse(changed, [tenant])).toThrow(
    "checksum changed",
  );
  const withTitle = (repetitions: number) => ({
    ...cursor,
    entries: cursor.entries.map((entry) =>
      entry.kind === "model"
        ? {
            ...entry,
            records: entry.records.map((record) => ({
              ...record,
              titles: ["\n😀".repeat(repetitions)],
            })),
          }
        : entry,
    ),
  });
  const below = UrgiisCursor.checkpoint(
    withTitle(Math.floor((URGIIS_MAX_CURSOR_BYTES - 100_000) / 6)),
    [tenant],
  );
  expect(
    Buffer.byteLength(UrgiisCursor.serialize(below, [tenant])),
  ).toBeLessThan(URGIIS_MAX_CURSOR_BYTES);
  expect(() =>
    UrgiisCursor.checkpoint(withTitle(Math.ceil(URGIIS_MAX_CURSOR_BYTES / 6)), [
      tenant,
    ]),
  ).toThrow("exceeds 16 MiB");
});

test("cold census checkpoints can resume after 40 hours but stop before three days", async () => {
  const initial = UrgiisCursor.initial([tenant]);
  const cold = UrgiisCursor.fromWire(
    UrgiisCursor.serialize(
      UrgiisCursor.checkpoint(
        { ...initial, startedAt: 1000, asOf: 1000, runKind: "cold" },
        [tenant],
      ),
      [tenant],
    ),
    [tenant],
  );
  const resumed = await Effect.runPromise(
    streamUrgiisInventory({
      tenants: [tenant],
      startCursor: cold,
      now: 1000 + 40 * 3600_000,
      maxPages: 1,
      readPage: () => Effect.succeed(responses[0] ?? ""),
      onBatch: () => Effect.die("An opening owner response must not publish"),
    }),
  );
  expect(resumed.status).toBe("paused");
  expect(resumed.pagesProcessed).toBe(1);
  expect(resumed.cursor.startedAt).toBe(1000);
  const stopped = await Effect.runPromise(
    streamUrgiisInventory({
      tenants: [tenant],
      startCursor: cold,
      now: 1000 + 72 * 3600_000 - 8 * 60_000,
      readPage: () => Effect.die("Expired cold census must not make requests"),
      onBatch: () => Effect.die("Expired cold census must not publish"),
    }),
  );
  expect(stopped.status).toBe("failed");
  expect(stopped.pagesProcessed).toBe(0);
  expect(stopped.errors.join(" ")).toContain("three-day cold census deadline");
});

test("a cold census completes distinct tenants across 40 hours with one fixed clock", async () => {
  const other = {
    ...tenant,
    code: "other",
    yard: { ...tenant.yard, code: "other" },
  };
  const tenants = [tenant, other];
  let cursor = UrgiisCursor.initial(tenants);
  let censusState: unknown;
  let reads = 0;
  let batches = 0;
  while (cursor.phase !== "complete") {
    const result = await Effect.runPromise(
      streamUrgiisInventory({
        tenants,
        startCursor: cursor,
        censusState,
        now: 1000 + (cursor.completed.length ? 40 * 3600_000 : 0),
        maxPages: 1,
        readPage: () =>
          Effect.succeed(responses[reads++ % responses.length] ?? ""),
        onBatch: () =>
          Effect.sync(() => {
            batches++;
          }),
      }),
    );
    expect(result.status).not.toBe("failed");
    expect(result.cursor.runKind).toBe("cold");
    expect(result.cursor.startedAt).toBe(1000);
    censusState = result.checkpointState ?? censusState;
    cursor = UrgiisCursor.fromWire(
      UrgiisCursor.serialize(result.cursor, tenants),
      tenants,
    );
  }
  expect(reads).toBe(responses.length * 2);
  expect(batches).toBe(2);
  expect(cursor.completed).toEqual([
    { code: tenant.code, accepted: 1 },
    { code: other.code, accepted: 1 },
  ]);
});

test("cold checkpoints reject carried model evidence even inside the extended deadline", async () => {
  let cursor = UrgiisCursor.initial([tenant]);
  let reads = 0;
  while (cursor.phase === "opening") {
    const result = await Effect.runPromise(
      streamUrgiisInventory({
        tenants: [tenant],
        startCursor: cursor,
        now: 1000,
        maxPages: 1,
        readPage: () => Effect.succeed(responses[reads++] ?? ""),
        onBatch: () => Effect.die("The opening graph must not publish"),
      }),
    );
    cursor = result.cursor;
  }
  if (cursor.phase !== "closing")
    throw new Error("Expected closing model frontier");
  expect(() =>
    UrgiisCursor.checkpoint(
      {
        ...cursor,
        entries: cursor.entries.map((e) =>
          e.kind === "model"
            ? {
                ...e,
                bytes: 0,
                freshness: { ...e.freshness, kind: "carried" },
              }
            : e,
        ),
      },
      [tenant],
    ),
  ).toThrow("cold census cannot carry prior model evidence");
});

test.each([0, 4, 5, "photo"] as const)(
  "supplier mismatch at request %s blocks only that tenant and resumes healthy tenants",
  async (mismatchAt) => {
    const other = {
      ...tenant,
      code: "healthy",
      yard: { ...tenant.yard, code: "healthy" },
    };
    const tenants = [tenant, other];
    let cursor = UrgiisCursor.initial(tenants);
    let reads = 0;
    let healthyReads = 0;
    let state: unknown;
    const vehicles: string[] = [];
    const warnings: string[] = [];
    let chunks = 0;
    while (cursor.phase !== "complete") {
      if (++chunks > 20)
        throw new Error("Tenant isolation did not reach terminal evidence");
      const result = await Effect.runPromise(
        streamUrgiisInventory({
          tenants,
          startCursor: cursor,
          maxPages: 1,
          censusState: state,
          readPage: (_url, current) => {
            const index =
              current.code === tenant.code ? reads++ : healthyReads++;
            const raw = responses[index] ?? "";
            return Effect.succeed(
              current.code === tenant.code &&
                mismatchAt === "photo" &&
                index === 4
                ? raw.replace("cloudfront.net/aa01/", "cloudfront.net/zz99/")
                : current.code === tenant.code && index === mismatchAt
                  ? raw.replace("var urgid = 'AA01'", "var urgid = 'ZZ99'")
                  : raw,
            );
          },
          onBatch: (batch) =>
            Effect.sync(() => {
              vehicles.push(...batch.map((v) => v.locationCode));
            }),
        }),
      );
      if (result.checkpointState) state = result.checkpointState;
      warnings.push(...result.warnings);
      cursor = UrgiisCursor.fromWire(
        UrgiisCursor.serialize(result.cursor, tenants),
        tenants,
      );
    }
    expect(cursor.completed).toEqual([
      {
        code: tenant.code,
        blocked: expect.stringContaining(
          mismatchAt === "photo"
            ? "unexpected supplier photo zz99"
            : "supplier identity changed",
        ),
      },
      { code: other.code, accepted: 1 },
    ]);
    expect(vehicles).toEqual([other.code]);
    expect(warnings.join(" ")).toContain(
      mismatchAt === "photo"
        ? "yard attribution must be requalified"
        : "expected AA01",
    );
    expect(reads).toBe(mismatchAt === "photo" ? 8 : mismatchAt + 1);
  },
);

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("URG IIS keeps advancing when every shared host turn waits 150 seconds", async () => {
  // About 20 URG sources share one lease at 07:00, so each turn waits about
  // 2.5 minutes. One transient HTTP 500 retried in a second queued turn used to
  // carry the chunk past its eight-minute wall deadline, which discarded every
  // checkpoint the chunk had validated. Each attempt still takes its own turn.
  const site: UrgiisTenant = { ...tenant, origin: "https://eagleautopart.com" };
  const paths = [
    "/",
    "/parts/makes/",
    "/recent-arrivals/",
    make.path,
    model.path,
    "/",
    "/parts/makes/",
    make.path,
  ];
  const requested: string[] = [];
  let failed = false;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      if (!failed && url === site.origin + "/parts/makes/") {
        failed = true;
        return new Response("", { status: 500 });
      }
      const raw = responses[requested.length];
      requested.push(url);
      if (raw === undefined) throw new Error("Unexpected URG request " + url);
      return new Response(raw, {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    },
    { preconnect: originalFetch.preconnect },
  );
  let cursor = UrgiisCursor.initial([site]);
  const pages: number[] = [];
  const turns: number[] = [];
  let vehicles = 0;
  while (cursor.phase !== "complete" && pages.length < 10) {
    const chunk = await runWithQueuedHost(
      streamUrgiisInventoryFromProvider({
        tenants: [site],
        startCursor: cursor,
        maxPages: 3,
        onBatch: (batch) =>
          Effect.sync(() => {
            vehicles += batch.length;
          }),
      }),
      { turnWaitMs: 150_000 },
    );
    if (Either.isLeft(chunk.result)) throw chunk.result.left;
    const result: UrgiisStreamResult = chunk.result.right;
    expect(result.errors).toEqual([]);
    // Every chunk returns an advanced checkpoint and releases each lease in time.
    expect(result.pagesProcessed).toBeGreaterThan(0);
    expect(chunk.elapsedMs).toBeLessThanOrEqual(6 * 60_000);
    expect(chunk.turns.every((turn) => turn.releasedAt !== null)).toBe(true);
    pages.push(result.pagesProcessed);
    turns.push(chunk.turns.length);
    cursor = UrgiisCursor.fromWire(
      UrgiisCursor.serialize(result.cursor, [site]),
      [site],
    );
  }
  expect(cursor.phase).toBe("complete");
  expect(failed).toBe(true);
  expect(pages).toEqual([1, 2, 2, 2, 1]);
  expect(turns).toEqual([2, 2, 2, 2, 1]);
  expect(vehicles).toBe(1);
  expect(requested).toEqual(paths.map((path) => site.origin + path));
}, 120_000);

const healthy: UrgiisTenant = {
  ...tenant,
  code: "healthy",
  yard: { ...tenant.yard, code: "healthy" },
};
/** Crawls `tenants` chunk by chunk through the wire format, feeding each
 * tenant its own copy of `responses` unless `read` overrides that read. */
async function crawl(
  tenants: readonly UrgiisTenant[],
  read: (
    index: number,
    current: UrgiisTenant,
  ) => ReturnType<
    Parameters<typeof streamUrgiisInventory>[0]["readPage"]
  > | null,
) {
  let cursor = UrgiisCursor.initial(tenants);
  let state: unknown;
  const reads = new Map<string, number>();
  const published: string[] = [];
  const warnings: string[] = [];
  for (let chunks = 0; cursor.phase !== "complete"; chunks++) {
    if (chunks > 40)
      throw new Error("The crawl did not reach terminal evidence");
    const result = await Effect.runPromise(
      streamUrgiisInventory({
        tenants,
        startCursor: cursor,
        maxPages: 1,
        censusState: state,
        readPage: (_url, current) => {
          const index = reads.get(current.code) ?? 0;
          reads.set(current.code, index + 1);
          return read(index, current) ?? Effect.succeed(responses[index] ?? "");
        },
        onBatch: (batch) =>
          Effect.sync(() => {
            published.push(...batch.map((v) => v.locationCode));
          }),
      }),
    );
    if (result.status === "failed") throw new Error(result.errors.join("; "));
    if (result.checkpointState) state = result.checkpointState;
    warnings.push(...result.warnings);
    cursor = UrgiisCursor.fromWire(
      UrgiisCursor.serialize(result.cursor, tenants),
      tenants,
    );
  }
  return { cursor, reads, published, warnings };
}
const undeclared = (raw: string) => raw.replace("var urgid = 'AA01';", "");

test("a page that declares no supplier is read again instead of blocking its tenant", async () => {
  // Linder's (Nov 18) and Chuckran (Nov 19) each served one such model page.
  const { cursor, reads, published, warnings } = await crawl(
    [tenant],
    (index) =>
      index === 4
        ? Effect.succeed(undeclared(responses[4] ?? ""))
        : index > 4
          ? Effect.succeed(responses[index - 1] ?? "")
          : null,
  );
  expect(cursor.completed).toEqual([{ code: tenant.code, accepted: 1 }]);
  expect(published).toEqual([tenant.code]);
  expect(reads.get(tenant.code)).toBe(responses.length + 1);
  expect(warnings.join(" ")).toContain("declares no supplier");
});

test("a page that never declares its supplier blocks only its tenant after three reads", async () => {
  let modelReads = 0;
  const { cursor, published } = await crawl(
    [tenant, healthy],
    (index, current) => {
      if (current.code !== tenant.code || index < 4) return null;
      modelReads++;
      return Effect.succeed(undeclared(responses[4] ?? ""));
    },
  );
  expect(modelReads).toBe(3);
  expect(cursor.completed).toEqual([
    {
      code: tenant.code,
      blocked: expect.stringContaining(
        "declared no supplier (var urgid) in 3 reads",
      ),
    },
    { code: healthy.code, accepted: 1 },
  ]);
  expect(published).toEqual([healthy.code]);
});

test("HTTP 403 without Retry-After blocks only its tenant", async () => {
  // United returned this on Nov 19 and stopped the whole source.
  const { cursor, reads, published } = await crawl(
    [tenant, healthy],
    (index, current) =>
      current.code === tenant.code && index === 1
        ? Effect.fail({
            ...urgiisError("request/body", "HTTP403"),
            kind: "blocked" as const,
            status: 403 as const,
            retryAfterMs: 0,
          })
        : null,
  );
  expect(reads.get(tenant.code)).toBe(2);
  expect(cursor.completed).toEqual([
    { code: tenant.code, blocked: expect.stringContaining("HTTP403") },
    { code: healthy.code, accepted: 1 },
  ]);
  expect(published).toEqual([healthy.code]);
});

test("a missing ordinary receipt stops its tenant before another read", async () => {
  const { cursor, reads, published } = await crawl(
    [tenant, healthy],
    (index, current) =>
      current.code === tenant.code && index === 1
        ? Effect.fail({
            ...urgiisError("ordinary receipt", "Missing UTC owner"),
            kind: "receipt" as const,
          })
        : null,
  );

  expect(reads.get(tenant.code)).toBe(2);
  expect(cursor.completed).toEqual([
    {
      code: tenant.code,
      blocked: expect.stringContaining("Missing UTC owner"),
    },
    { code: healthy.code, accepted: 1 },
  ]);
  expect(published).toEqual([healthy.code]);
});

test("a page that keeps failing blocks only its tenant after three chunk attempts", async () => {
  const { cursor, reads, published, warnings } = await crawl(
    [tenant, healthy],
    (index, current) =>
      current.code === tenant.code && index >= 1
        ? Effect.fail(urgiisError("request/body", "HTTP500"))
        : null,
  );
  expect(reads.get(tenant.code)).toBe(4);
  expect(warnings.join(" ")).toContain("attempt 3 of 3");
  expect(cursor.completed).toEqual([
    {
      code: tenant.code,
      blocked: expect.stringContaining("failed in 3 separate chunks"),
    },
    { code: healthy.code, accepted: 1 },
  ]);
  expect(published).toEqual([healthy.code]);
});

const VIN_WEIGHTS = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2];
const VIN_VALUES: Record<string, number> = {
  U: 4,
  D: 4,
  E: 5,
  F: 6,
  G: 7,
  A: 1,
};
/** A valid 2016 VIN per serial number. */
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

/** Crawls a yard attributed by seller, whose 20 cars each have a detail page,
 * with the pages of the first `missing` cars answering as `failure`. */
async function crawlSellerYard(
  missing: number,
  failure: ReturnType<typeof urgiisError>,
) {
  const site: UrgiisTenant = {
    ...tenant,
    attribution: {
      kind: "seller",
      additionalYards: [],
      sellerYards: { AA01: tenant.yard.code },
      minimumByYard: { [tenant.yard.code]: 1 },
    },
  };
  const stocks = Array.from({ length: 20 }, (_, i) => `JC${1000 + i}`);
  const cards = stocks.map((stock, i) => card(vinFor(i), "2016", stock));
  const pages = new Map([
    ["/", document("")],
    [make.path, menu.replace(">1<", ">20<")],
    [site.makesPath, makes.replace(">1<", ">20<")],
    [model.path, document(`<div class="card-deck">${cards.join("")}</div>`)],
    ["/recent-arrivals/", responses[2] ?? ""],
  ]);
  let cursor = UrgiisCursor.initial([site]);
  let state: unknown;
  let count = 0;
  const warnings: string[] = [];
  while (cursor.phase !== "complete") {
    const result = await Effect.runPromise(
      streamUrgiisInventory({
        tenants: [site],
        startCursor: cursor,
        maxPages: 3,
        censusState: state,
        readPage: (url) => {
          const { pathname } = new URL(url);
          const known = pages.get(pathname);
          if (known !== undefined) return Effect.succeed(known);
          const stock = pathname.split("/")[4] ?? "";
          return stocks.indexOf(stock) < missing
            ? Effect.fail(failure)
            : Effect.succeed(
                document(
                  `<input name="stockno" value="${stock}"><input name="yearin" value="2016"><input name="sellingurgid" value="AA01"><li class="iis-lisku">SKU: AA011234</li>`,
                ),
              );
        },
        onBatch: (batch) =>
          Effect.sync(() => {
            count += batch.length;
          }),
      }),
    );
    if (result.status === "failed") throw new Error(result.errors.join("; "));
    if (result.checkpointState) state = result.checkpointState;
    warnings.push(...result.warnings);
    cursor = UrgiisCursor.fromWire(
      UrgiisCursor.serialize(result.cursor, [site]),
      [site],
    );
  }
  return { completed: cursor.completed[0], count, warnings };
}
const missingPage = {
  ...urgiisError("request/body", "HTTP404"),
  kind: "missing",
} as const;

test("a car whose own page is missing is left out and its yard still publishes", async () => {
  const { completed, count, warnings } = await crawlSellerYard(1, missingPage);
  expect(completed).toMatchObject({ code: tenant.code, accepted: 19 });
  expect(count).toBe(19);
  expect(warnings.join(" ")).toContain("so this car is left out");
});

test("a yard missing more than a tenth of its car pages is still blocked", async () => {
  const { completed, count } = await crawlSellerYard(3, missingPage);
  expect(completed).toMatchObject({
    blocked: expect.stringContaining("3/20 rejected"),
  });
  expect(count).toBe(0);
});

test("a car page that fails for another reason still blocks its yard", async () => {
  const { completed } = await crawlSellerYard(
    1,
    urgiisError("request/body", "HTTP500"),
  );
  expect(completed).toMatchObject({
    blocked: expect.stringContaining("failed in 3 separate chunks"),
  });
});

test("a page that fails twice and then reads publishes its tenant", async () => {
  const { cursor, reads } = await crawl([tenant], (index) =>
    index === 1 || index === 2
      ? Effect.fail(urgiisError("request/body", "HTTP500"))
      : index > 2
        ? Effect.succeed(responses[index - 2] ?? "")
        : null,
  );
  expect(cursor.completed).toEqual([{ code: tenant.code, accepted: 1 }]);
  expect(reads.get(tenant.code)).toBe(responses.length + 2);
});

test.each([
  [
    "closing ownership change",
    5,
    document("").replace("123 Main St", "456 Other St"),
    "ownership",
  ],
  [
    "a changed opening directory",
    3,
    menu.replace("</div>", `${link("../", "UP", 1)}</div>`),
    "directory",
  ],
] as const)(
  "%s blocks only its tenant without rereading",
  async (_name, at, changed, reason) => {
    const { cursor, reads, published } = await crawl(
      [tenant, healthy],
      (index, current) =>
        current.code === tenant.code && index === at
          ? Effect.succeed(changed)
          : null,
    );
    expect(reads.get(tenant.code)).toBe(at + 1);
    expect(cursor.completed).toEqual([
      { code: tenant.code, blocked: expect.stringContaining(reason) },
      { code: healthy.code, accepted: 1 },
    ]);
    expect(published).toEqual([healthy.code]);
  },
);

test("a tenant below its admission floor blocks only that tenant", async () => {
  const { cursor, published } = await crawl(
    [{ ...tenant, minimumInventory: 5 }, healthy],
    () => null,
  );
  expect(cursor.completed).toEqual([
    { code: tenant.code, blocked: expect.stringContaining("failed admission") },
    { code: healthy.code, accepted: 1 },
  ]);
  expect(published).toEqual([healthy.code]);
});

test("a browser tenant's spent Kernel capacity defers the chunk instead of failing its page", async () => {
  // A tenant read through Kernel browsers opens one inside the request; a
  // busy plan or spent cap sends nothing, so it must not count as a failed
  // read that eventually blocks the tenant.
  const capacity = () =>
    Effect.fail(
      new ProviderCapacityDeferred({
        provider: "The Kernel spend guard",
        detail: "Ace's daily cap is spent.",
      }),
    );
  let reads = 0;
  const advanced = await Effect.runPromise(
    streamUrgiisInventory({
      tenants: [tenant],
      maxPages: 3,
      readPage: () =>
        reads++ === 0 ? Effect.succeed(responses[0] ?? "") : capacity(),
      onBatch: () => Effect.void,
    }),
  );
  expect(advanced.status).toBe("paused");
  expect(advanced.pagesProcessed).toBe(1);
  expect(advanced.cursor.completed).toEqual([]);
  expect(advanced.cursor).not.toHaveProperty("failedReads");
  const deferral = await Effect.runPromise(
    streamUrgiisInventory({
      tenants: [tenant],
      startCursor: advanced.cursor,
      censusState: advanced.checkpointState,
      maxPages: 3,
      readPage: capacity,
      onBatch: () => Effect.void,
    }),
  ).catch((error: unknown) => error);
  expect(ProviderChunkClock.deferralOf(deferral)).toBeInstanceOf(
    ProviderCapacityDeferred,
  );
});

test("Boat initial-page blocked or timeout fails fast in 1 chunk and 2 consecutive Boat failures trip the circuit breaker", async () => {
  const makeSite = (
    code: string,
    transport?: "boat" | "proxy",
  ): UrgiisTenant => ({
    ...tenant,
    code,
    transport,
    origin: `https://${code}.example.com`,
    yard: {
      ...tenant.yard,
      code,
      name: code,
      websiteUrl: `https://${code}.example.com/`,
    },
  });
  const directFirst = makeSite("direct-first");
  const boat1 = makeSite("boat-1", "boat");
  const boat2 = makeSite("boat-2", "boat");
  const boat3 = makeSite("boat-3", "boat");
  const boat4 = makeSite("boat-4", "boat");
  const proxyLast = makeSite("proxy-last", "proxy");
  const list = [directFirst, boat1, boat2, boat3, boat4, proxyLast];

  const { cursor, reads, published } = await crawl(list, (index, current) => {
    if (current.code === "boat-1" && index === 0) {
      return Effect.fail({
        ...urgiisError("request/body", "HTTP 403 cf-mitigated=challenge"),
        kind: "blocked" as const,
        status: 403 as const,
        retryAfterMs: 0,
      });
    }
    if (current.code === "boat-2" && index === 0) {
      return Effect.fail({
        ...urgiisError(
          "request/body",
          "Boat reader read failed: the service answered HTTP 502",
        ),
        kind: "boat-timeout" as const,
      });
    }
    if (current.code === "boat-3" || current.code === "boat-4") {
      throw new Error(`Circuit breaker should have skipped ${current.code}`);
    }
    return null;
  });

  expect(reads.get("boat-1")).toBe(1);
  expect(reads.get("boat-2")).toBe(1);
  expect(reads.get("boat-3")).toBeUndefined();
  expect(reads.get("boat-4")).toBeUndefined();
  expect(published).toEqual(["direct-first", "proxy-last"]);
  expect(cursor.completed).toEqual([
    { code: "direct-first", accepted: 1 },
    {
      code: "boat-1",
      blocked: expect.stringContaining("Boat initial page blocked/timed out:"),
    },
    {
      code: "boat-2",
      blocked: expect.stringContaining("Boat initial page blocked/timed out:"),
    },
    {
      code: "boat-3",
      blocked: expect.stringContaining("Boat circuit breaker tripped:"),
    },
    {
      code: "boat-4",
      blocked: expect.stringContaining("Boat circuit breaker tripped:"),
    },
    { code: "proxy-last", accepted: 1 },
  ]);
});

test("Boat closing owner failure retries normally and once any Boat yard opens, later challenged Boat yards do not trip the breaker", async () => {
  const makeSite = (code: string): UrgiisTenant => ({
    ...tenant,
    code,
    transport: "boat",
    origin: `https://${code}.example.com`,
    yard: {
      ...tenant.yard,
      code,
      name: code,
      websiteUrl: `https://${code}.example.com/`,
    },
  });
  const boat1 = makeSite("boat-open");
  const boat2 = makeSite("boat-bad-1");
  const boat3 = makeSite("boat-bad-2");
  const boat4 = makeSite("boat-healthy");
  let boat1ClosingFailed = false;
  const { cursor, published } = await crawl(
    [boat1, boat2, boat3, boat4],
    (index, current) => {
      // Closing owner read on boat-open fails once with boat-timeout: must retry via readAgain and accept!
      if (current.code === "boat-open") {
        if (index === 5 && !boat1ClosingFailed) {
          boat1ClosingFailed = true;
          return Effect.fail({
            ...urgiisError("request/body", "closing owner transient 502"),
            kind: "boat-timeout" as const,
          });
        }
        if (index > 5) return Effect.succeed(responses[index - 1] ?? "");
      }
      if (
        (current.code === "boat-bad-1" || current.code === "boat-bad-2") &&
        index === 0
      ) {
        return Effect.fail({
          ...urgiisError("request/body", "HTTP 403 cf-mitigated=challenge"),
          kind: "blocked" as const,
          status: 403 as const,
          retryAfterMs: 0,
        });
      }
      return null;
    },
  );
  expect(boat1ClosingFailed).toBe(true);
  expect(published).toEqual(["boat-open", "boat-healthy"]);
  expect(cursor.completed).toEqual([
    { code: "boat-open", accepted: 1 },
    {
      code: "boat-bad-1",
      blocked: expect.stringContaining("Boat initial page blocked/timed out:"),
    },
    {
      code: "boat-bad-2",
      blocked: expect.stringContaining("Boat initial page blocked/timed out:"),
    },
    { code: "boat-healthy", accepted: 1 },
  ]);
});

test("Boat closing 403 without Retry-After retries via readAgain and accepts cars without discarding crawl or incrementing breaker", async () => {
  const makeSite = (code: string): UrgiisTenant => ({
    ...tenant,
    code,
    transport: "boat",
    origin: `https://${code}.example.com`,
    yard: {
      ...tenant.yard,
      code,
      name: code,
      websiteUrl: `https://${code}.example.com/`,
    },
  });
  const boat1 = makeSite("boat-closing-403");
  const boat2 = makeSite("boat-opening-403");
  let closing403Injected = false;
  const { cursor, reads, published } = await crawl(
    [boat1, boat2],
    (index, current) => {
      if (current.code === "boat-closing-403") {
        // Closing owner reread (index 5) returns HTTP 403 without Retry-After once; next chunk retries and accepts.
        if (index === 5 && !closing403Injected) {
          closing403Injected = true;
          return Effect.fail({
            ...urgiisError("request/body", "HTTP 403 closing challenge"),
            kind: "blocked" as const,
            status: 403 as const,
            retryAfterMs: 0,
          });
        }
        if (index > 5) return Effect.succeed(responses[index - 1] ?? "");
      }
      if (current.code === "boat-opening-403" && index === 0) {
        return Effect.fail({
          ...urgiisError("request/body", "HTTP 403 opening challenge"),
          kind: "blocked" as const,
          status: 403 as const,
          retryAfterMs: 0,
        });
      }
      return null;
    },
  );
  expect(closing403Injected).toBe(true);
  expect(reads.get("boat-closing-403")).toBe(responses.length + 1);
  // Opening-phase 403 still fails fast immediately in 1 read.
  expect(reads.get("boat-opening-403")).toBe(1);
  expect(published).toEqual(["boat-closing-403"]);
  expect(cursor.completed).toEqual([
    { code: "boat-closing-403", accepted: 1 },
    {
      code: "boat-opening-403",
      blocked: expect.stringContaining("Boat initial page blocked/timed out:"),
    },
  ]);
});

test("3 failed wake chunks on one Boat yard do not mark Boat opened or disarm the breaker for subsequent challenged yards", async () => {
  const makeSite = (code: string): UrgiisTenant => ({
    ...tenant,
    code,
    transport: "boat",
    origin: `https://${code}.example.com`,
    yard: {
      ...tenant.yard,
      code,
      name: code,
      websiteUrl: `https://${code}.example.com/`,
    },
  });
  const boat1 = makeSite("wake-blocked");
  const boat2 = makeSite("challenged-1");
  const boat3 = makeSite("challenged-2");
  const boat4 = makeSite("skipped-by-breaker");
  const list = [boat1, boat2, boat3, boat4];

  expect(
    hasAnyBoatYardOpened(
      [
        {
          code: "wake-blocked",
          blocked:
            "https://wake-blocked.example.com/ failed in 3 separate chunks. URG IIS boat reader: Boat answered HTTP 502",
        },
      ],
      [],
      list,
    ),
  ).toBe(false);

  const { cursor, reads, published } = await crawl(list, (index, current) => {
    if (current.code === "wake-blocked") {
      return Effect.fail(
        urgiisError("boat reader", "Boat answered HTTP 502 during wake"),
      );
    }
    if (
      (current.code === "challenged-1" || current.code === "challenged-2") &&
      index === 0
    ) {
      return Effect.fail({
        ...urgiisError("request/body", "HTTP 403 cf-mitigated=challenge"),
        kind: "blocked" as const,
        status: 403 as const,
        retryAfterMs: 0,
      });
    }
    if (current.code === "skipped-by-breaker") {
      throw new Error("Breaker should have skipped skipped-by-breaker");
    }
    return null;
  });

  expect(reads.get("wake-blocked")).toBe(3);
  expect(reads.get("challenged-1")).toBe(1);
  expect(reads.get("challenged-2")).toBe(1);
  expect(reads.get("skipped-by-breaker")).toBeUndefined();
  expect(published).toEqual([]);
  expect(cursor.completed).toEqual([
    {
      code: "wake-blocked",
      blocked: expect.stringContaining("failed in 3 separate chunks"),
    },
    {
      code: "challenged-1",
      blocked: expect.stringContaining("Boat initial page blocked/timed out:"),
    },
    {
      code: "challenged-2",
      blocked: expect.stringContaining("Boat initial page blocked/timed out:"),
    },
    {
      code: "skipped-by-breaker",
      blocked: expect.stringContaining(
        "Boat circuit breaker tripped: 2 consecutive Boat tenants (challenged-1, challenged-2)",
      ),
    },
  ]);
});
