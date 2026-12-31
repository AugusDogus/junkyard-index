import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VehicleKey } from "@junkyard-index/inventory/vehicle-key";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import type { EnginePhotoMirror } from "../engine/photo-mirror.ts";
import type { IngestionDay, SourceDefinition } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedPageEntry, type RecordedRun } from "../testing/replay.ts";
import {
  createYardConnectProSource,
  parseYardConnectAjaxHtml,
  parseYardConnectBootstrap,
  parseYardConnectDate,
  validateYardConnectDirectPhotoUrl,
  validateYardSmartActiveStorageUrl,
  type YardConnectProConfig,
  type YardConnectProRow,
  type YardConnectProState,
} from "./yardconnect-pro.ts";

const DAY: IngestionDay = "2026-12-31";
const ORIGIN = "https://example-yard.test";
const SEARCH_URL = `${ORIGIN}/search-inventory/`;
const AJAX_URL = `${ORIGIN}/wp-admin/admin-ajax.php`;
const NONCE = "a1b2c3d4e5";
const SIG = "a".repeat(40);

function signedRailsUrl(blobMessage: string): string {
  const blobPayload = Buffer.from(
    JSON.stringify({
      _rails: { message: blobMessage, exp: "2027-01-01T01:00:00.000Z", pur: "blob_id" },
    }),
    "utf8",
  ).toString("base64");

  const varPayload = Buffer.from(
    JSON.stringify({ _rails: { message: "var1", exp: null, pur: "variation" } }),
    "utf8",
  ).toString("base64");

  return `https://api.yardsmartapp.com/rails/active_storage/representations/redirect/${blobPayload}--${SIG}/${varPayload}--${SIG}/image.jpg`;
}

interface SyntheticVehicle {
  readonly vehicleId: string;
  readonly stockNumber: string | null;
  readonly location?: string;
  readonly year: number;
  readonly make: string;
  readonly model: string;
  readonly color?: string;
  readonly engine?: string;
  readonly row?: string;
  readonly dateSet?: string;
  readonly photoUrl?: string | null;
}

function renderBootstrapHtml(options: {
  readonly ajaxUrl?: string;
  readonly nonce?: string;
  readonly makes?: readonly string[];
  readonly locations?: readonly { readonly value: string; readonly label: string }[];
  readonly closeHtml?: boolean;
}): string {
  const makes = options.makes ?? ["Chevrolet", "Dodge", "Ford", "Honda", "Land Rover", "Toyota"];

  const locSelect =
    options.locations !== undefined
      ? `<select name="location"><option value="">All Locations</option>${options.locations
          .map((loc) => `<option value="${loc.value}">${loc.label}</option>`)
          .join("")}</select>`
      : "";

  const makeSelect = `<select name="make"><option value="">Select Make</option><option value="all">Show All Makes</option>${makes
    .map((m) => `<option value="${m}">${m}</option>`)
    .join("")}</select>`;

  const payload = JSON.stringify({
    ajax_url: options.ajaxUrl ?? AJAX_URL,
    nonce: options.nonce ?? NONCE,
  });

  const end = options.closeHtml === false ? "" : "</body></html>";

  return `<!doctype html><html><head><script>var yardconnectPublic = ${payload};</script></head><body>${locSelect}${makeSelect}${end}`;
}

function renderAjaxHtml(options: {
  readonly tableVehicles: readonly SyntheticVehicle[];
  readonly gridVehicles: readonly SyntheticVehicle[];
  readonly currentPage?: number;
  readonly maxPage?: number;
  readonly pageParamKey?: string;
  readonly includeLocationCol?: boolean;
}): string {
  const includeLoc = options.includeLocationCol !== false;

  const tableRows = options.tableVehicles
    .map((v) => {
      const thumb =
        v.photoUrl !== null && v.photoUrl !== undefined && v.stockNumber !== null
          ? `<span class="thumbnail-wrapper"><svg class="vehicle-thumbnail-icon" data-stock-number="${v.stockNumber}" data-full="${v.photoUrl}"></svg></span>`
          : `<span class="thumbnail-wrapper yardconnect-no-image-placeholder" aria-hidden="true"></span>`;

      const locCell = includeLoc ? `<td>${v.location ?? "North"}</td>` : "";

      return `<tr><td class="thumbnail">${thumb}</td>${locCell}<td>${v.make}</td><td>${v.model}</td><td>${v.year}</td><td>${v.color ?? "RED"}</td><td>${v.engine ?? "2.0L 4cyl"}</td><td>${v.row ?? "YARD 101"}</td><td>${v.dateSet ?? "12/30/26"}</td></tr>`;
    })
    .join("\n");

  const gridCards = options.gridVehicles
    .map((v) => {
      const hasPhoto = v.photoUrl !== null && v.photoUrl !== undefined;
      const imgCls = hasPhoto ? "" : "yc-no-gallery";
      const mainImgCls = hasPhoto ? "main-image" : "main-image no-gallery";

      const imgSrc =
        v.photoUrl ??
        `${ORIGIN}/wp-content/uploads/2026/08/img-yardconnect-pro-photo-not-available.webp`;

      const stockAttr = v.stockNumber !== null ? ` data-stock-number="${v.stockNumber}"` : "";

      const locDetail = includeLoc
        ? `<p class="yardconnect-card-details"><strong>Location:</strong> ${v.location ?? "North"}</p>`
        : "";

      return `<div class="yardconnect-vehicle-card">
        <div class="yardconnect-vehicle-card-img custom-gallery ${imgCls}" data-vehicle-id="${v.vehicleId}"${stockAttr}>
          <img src="${imgSrc}" class="${mainImgCls}" data-full="${imgSrc}" alt="${v.year} ${v.make} ${v.model}">
          <div class="hidden-gallery" style="display: none;"></div>
        </div>
        <div class="yardconnect-vehicle-info">
          <h3 class="yardconnect-card-title">${v.year} ${v.make} ${v.model}</h3>
          ${locDetail}
          <p class="yardconnect-card-details"><strong>Color:</strong> ${v.color ?? "RED"}</p>
          <p class="yardconnect-card-details"><strong>Engine:</strong> ${v.engine ?? "2.0L 4cyl"}</p>
          <p class="yardconnect-card-details"><strong>Yard Row:</strong> ${v.row ?? "YARD 101"}</p>
          <p class="yardconnect-card-details"><strong>Date Set:</strong> ${v.dateSet ?? "12/30/26"}</p>
        </div>
      </div>`;
    })
    .join("\n");

  const maxPage = options.maxPage ?? 1;
  const currentPage = options.currentPage ?? 1;
  const paramKey = options.pageParamKey ?? "paged_yardconnect-global-1";

  const pagination =
    maxPage > 1
      ? `<div class="yardconnect-pagination"><span aria-current="page" class="page-numbers current">${currentPage}</span><a class="page-numbers" href="/wp-admin/admin-ajax.php?${paramKey}=${maxPage}">${maxPage}</a></div>`
      : "";

  return `<div class="yardconnect-vehicles-wrapper">
    <div class="yardconnect-vehicles-table-view">
      <table class="yardconnect-vehicles-table">
        <thead><tr><th class="thumbnail">Image</th>${includeLoc ? "<th>Location</th>" : ""}<th>Make</th><th>Model</th><th>Year</th><th>Color</th><th>Engine</th><th>Yard Row</th><th>Date Set</th></tr></thead>
        <tbody>${tableRows}</tbody>
      </table>
    </div>
    <div class="yardconnect-vehicles-grid-view">
      <div class="yardconnect-vehicles-grid">${gridCards}</div>
    </div>
  </div>${pagination}`;
}

function makeConfig(overrides?: Partial<YardConnectProConfig>): YardConnectProConfig {
  return {
    source: "upullitne",
    label: "Demo YardConnect",
    origin: ORIGIN,
    searchPath: "/search-inventory/",
    locationParam: "location",
    locationSelectName: "location",
    photoPolicy: { kind: "yardsmart-active-storage" },
    yards: [
      {
        code: "NORTH",
        name: "Demo Yard - North",
        operator: "Demo Yard",
        address: "100 Main St",
        city: "Omaha",
        state: "NE",
        stateName: "Nebraska",
        postalCode: "68110",
        lat: 41.28,
        lng: -95.96,
        websiteUrl: `${ORIGIN}/`,
        phone: "402-555-0100",
        email: null,
        initialMinimumCount: 1,
        locationParamValue: "North",
        tableLocationLabel: "Omaha North",
      },
    ],
    ...overrides,
  };
}

function pageEntry(input: {
  readonly method: "GET" | "POST";
  readonly url: string;
  readonly requestBody: string | null;
  readonly bodyText: string;
}): RecordedPageEntry {
  return {
    envelope: {
      version: 1,
      source: "upullitne",
      day: DAY,
      runId: "yc-unit",
      request: { method: input.method, url: input.url, requestBody: input.requestBody },
      response: {
        status: 200,
        finalUrl: input.url,
        headers: { "content-type": "text/html; charset=utf-8" },
      },
    },
    bodyText: input.bodyText,
  };
}

function ajaxRequestBody(params: {
  readonly locationParam?: string;
  readonly locationValue?: string;
  readonly pageParamKey?: string;
  readonly pageNumber?: number;
}): string {
  const form = new URLSearchParams();
  form.set("action", "yardconnect_search_vehicles");
  form.set("nonce", NONCE);

  if (params.locationParam !== undefined && params.locationValue !== undefined) {
    form.set(params.locationParam, params.locationValue);
  }

  form.set("make", "all");
  form.set("model", "all");
  form.set("view", "grid");

  if (params.pageNumber !== undefined && params.pageNumber > 1 && params.pageParamKey) {
    form.set(params.pageParamKey, String(params.pageNumber));
  }

  return form.toString();
}

describe("YardConnect Pro helpers and boundary parsers", () => {
  test("parses MM/DD/YY, MM/DD/YYYY, and ISO dates and rejects invalid calendar dates", () => {
    expect(parseYardConnectDate("12/30/26")).toBe("2026-12-30");
    expect(parseYardConnectDate("08/19/26")).toBe("2026-08-19");
    expect(parseYardConnectDate("1/5/2026")).toBe("2026-01-05");
    expect(parseYardConnectDate("1999-07-04")).toBe("1999-07-04");
    expect(parseYardConnectDate("12/31/99")).toBe("1999-12-31");
    expect(parseYardConnectDate("02/30/26")).toBeNull();
    expect(parseYardConnectDate("")).toBeNull();
    expect(parseYardConnectDate(null)).toBeNull();
  });

  test("validates YardSmart ActiveStorage and direct HTTPS photo URLs fail-closed", () => {
    const validSigned = signedRailsUrl("blob-123");
    expect(validateYardSmartActiveStorageUrl(validSigned)).toBe(validSigned);
    expect(
      validateYardSmartActiveStorageUrl(
        "https://evil.test/rails/active_storage/blobs/redirect/a/b.jpg",
      ),
    ).toBeNull();
    expect(validateYardSmartActiveStorageUrl(`${validSigned}?extra=1`)).toBeNull();
    expect(
      validateYardSmartActiveStorageUrl(
        "https://api.yardsmartapp.com/rails/active_storage/representations/redirect/bad--sig/bad--sig/image.jpg",
      ),
    ).toBeNull();

    expect(
      validateYardConnectDirectPhotoUrl(
        "https://example-yard.test/wp-content/uploads/2026/car.jpg?v=1",
        ["example-yard.test"],
      ),
    ).toBe("https://example-yard.test/wp-content/uploads/2026/car.jpg");

    expect(
      validateYardConnectDirectPhotoUrl(
        "https://example-yard.test/wp-content/uploads/2026/08/img-yardconnect-pro-photo-not-available.webp",
        ["example-yard.test"],
      ),
    ).toBeNull();

    expect(
      validateYardConnectDirectPhotoUrl("https://evil.test/car.jpg", ["example-yard.test"]),
    ).toBeNull();
  });

  test("parseYardConnectBootstrap validates nonce, origin, makes, and exact location dropdown parity", () => {
    const cfg = makeConfig();

    const ok = parseYardConnectBootstrap(
      renderBootstrapHtml({ locations: [{ value: "North", label: "Omaha North" }] }),
      cfg,
    );

    expect(ok.ajaxUrl).toBe(AJAX_URL);
    expect(ok.nonce).toBe(NONCE);
    expect(ok.knownMakes).toContain("Land Rover");
    expect(ok.locationOptions).toEqual([{ value: "North", label: "Omaha North" }]);

    expect(() => parseYardConnectBootstrap(renderBootstrapHtml({ closeHtml: false }), cfg)).toThrow(
      /truncated/i,
    );

    expect(() =>
      parseYardConnectBootstrap(
        renderBootstrapHtml({
          ajaxUrl: "https://other-host.test/wp-admin/admin-ajax.php",
          locations: [{ value: "North", label: "Omaha North" }],
        }),
        cfg,
      ),
    ).toThrow(/moved off/i);

    expect(() =>
      parseYardConnectBootstrap(
        renderBootstrapHtml({
          nonce: "not-hex-zzz!",
          locations: [{ value: "North", label: "Omaha North" }],
        }),
        cfg,
      ),
    ).toThrow(/hex nonce/i);

    expect(() =>
      parseYardConnectBootstrap(
        renderBootstrapHtml({
          locations: [
            { value: "North", label: "Omaha North" },
            { value: "West", label: "Omaha West" },
          ],
        }),
        cfg,
      ),
    ).toThrow(/unconfigured location/i);

    expect(() => parseYardConnectBootstrap(renderBootstrapHtml({ locations: [] }), cfg)).toThrow(
      /disappeared from location dropdown/i,
    );
  });

  test("parseYardConnectAjaxHtml handles empty notice and fails closed on WP error or truncation", async () => {
    const empty = await parseYardConnectAjaxHtml("<p>No vehicles found.</p>", {
      label: "Demo",
    });

    expect(empty.kind).toBe("empty");

    await expect(parseYardConnectAjaxHtml("0", { label: "Demo" })).rejects.toThrow(
      /missing YardConnect table/i,
    );

    await expect(
      parseYardConnectAjaxHtml(
        `<table class="yardconnect-vehicles-table"><thead><tr><th>Make</th><th>Model</th><th>Year</th></tr></thead><tbody><tr><td>Ford</td><td>Focus</td><td>2015</td></tr>`,
        { label: "Demo" },
      ),
    ).rejects.toThrow(/truncated/i);
  });
});

describe("YardConnect Pro engine execution", () => {
  test("selectively paginates only non-photo pages, mirrors expiring YardSmart photos, and NEVER leaks yardsmartapp.com when unconfigured", async () => {
    const photo1 = signedRailsUrl("blob-p1");
    const photo2 = signedRailsUrl("blob-p2");
    const photo3 = signedRailsUrl("blob-p3");
    const photo4 = signedRailsUrl("blob-p4");

    // 6 cars across 3 pages (pageSize = 2):
    // Page 1: [0] non-photo, [1] photo
    // Page 2: [2] photo,     [3] photo   -> SKIPPED (all already have data-stock-number from Table View!)
    // Page 3: [4] non-photo, [5] photo   -> FETCHED (contains non-photo car [4])
    const allSix: readonly SyntheticVehicle[] = [
      {
        vehicleId: "101",
        stockNumber: "000000027101",
        location: "Omaha North",
        year: 2015,
        make: "Land Rover",
        model: "Range Rover Evoque",
        color: "BLK",
        photoUrl: null,
      },
      {
        vehicleId: "102",
        stockNumber: "000000027102",
        location: "Omaha North",
        year: 2012,
        make: "Ford",
        model: "Escape",
        color: "SILVER",
        photoUrl: photo1,
      },
      {
        vehicleId: "103",
        stockNumber: "000000027103",
        location: "Omaha North",
        year: 2011,
        make: "Honda",
        model: "Civic",
        color: "BLUE",
        photoUrl: photo2,
      },
      {
        vehicleId: "104",
        stockNumber: "000000027104",
        location: "Omaha North",
        year: 2010,
        make: "Toyota",
        model: "Camry",
        color: "WHITE",
        photoUrl: photo3,
      },
      {
        vehicleId: "105",
        stockNumber: "000000027105",
        location: "Omaha North",
        year: 2014,
        make: "Chevrolet",
        model: "Cruze",
        color: "RED",
        photoUrl: null,
      },
      {
        vehicleId: "106",
        stockNumber: "000000027106",
        location: "Omaha North",
        year: 2009,
        make: "Dodge",
        model: "Charger",
        color: "GRAY",
        photoUrl: photo4,
      },
    ];

    // Recording intentionally omits page 2 to prove selective pagination skips 100%-photo pages!
    const recording: RecordedRun = {
      source: "upullitne",
      day: DAY,
      runId: "yc-selective",
      pages: [
        pageEntry({
          method: "GET",
          url: SEARCH_URL,
          requestBody: null,
          bodyText: renderBootstrapHtml({
            locations: [{ value: "North", label: "Omaha North" }],
          }),
        }),
        pageEntry({
          method: "POST",
          url: AJAX_URL,
          requestBody: ajaxRequestBody({ locationParam: "location", locationValue: "North" }),
          bodyText: renderAjaxHtml({
            tableVehicles: allSix,
            gridVehicles: allSix.slice(0, 2),
            currentPage: 1,
            maxPage: 3,
          }),
        }),
        pageEntry({
          method: "POST",
          url: AJAX_URL,
          requestBody: ajaxRequestBody({
            locationParam: "location",
            locationValue: "North",
            pageParamKey: "paged_yardconnect-global-1",
            pageNumber: 3,
          }),
          bodyText: renderAjaxHtml({
            tableVehicles: allSix,
            gridVehicles: allSix.slice(4, 6),
            currentPage: 3,
            maxPage: 3,
          }),
        }),
      ],
    };

    const source = createYardConnectProSource(makeConfig());

    // 1. Without photoMirror: completes with all 6 cars, zero expiring yardsmartapp.com leaks.
    const noMirror = await Effect.runPromise(replayRecordedRun({ definition: source, recording }));

    expect(ChunkRunOutcome.$is("Complete")(noMirror.finalOutcome)).toBe(true);
    const vehiclesNoMirror = noMirror.vehicles.map((e) => e.vehicle);
    expect(vehiclesNoMirror).toHaveLength(6);
    expect(vehiclesNoMirror.some((v) => v.imageUrl?.includes("yardsmartapp.com"))).toBe(false);
    expect(vehiclesNoMirror.every((v) => v.imageUrl === null)).toBe(true);

    const byStock = new Map(vehiclesNoMirror.map((v) => [v.stockNumber ?? "", v]));
    const rover = byStock.get("000000027101");
    expect(rover?.vin).toBe("~nv1:upullitne:NORTH:000000027101:g1");
    expect(VehicleKey.isSynthetic(rover?.vin ?? "")).toBe(true);
    expect(rover?.make).toBe("Land Rover");
    expect(rover?.model).toBe("Range Rover Evoque");
    expect(rover?.color).toBe("Black");
    expect(rover?.availableDate).toBe("2026-12-30");

    // 2. With photoMirror: mirrors the 4 signed photos into R2 URLs while keeping non-photo cars null.
    const mirroredSources: string[] = [];

    const mirror: EnginePhotoMirror = {
      preserve(req, month) {
        mirroredSources.push(req.sourceUrl);
        const hash = String(mirroredSources.length).padStart(64, "0");

        return Effect.succeed({
          kind: "preserved",
          imageUrl: `/api/inventory-photos/m/${month}/${hash}`,
        });
      },
    };

    const withMirror = await Effect.runPromise(
      replayRecordedRun({ definition: source, recording, photoMirror: mirror }),
    );

    expect(ChunkRunOutcome.$is("Complete")(withMirror.finalOutcome)).toBe(true);
    const mirroredVehicles = withMirror.vehicles.map((e) => e.vehicle);
    expect(mirroredVehicles).toHaveLength(6);
    expect(mirroredSources).toHaveLength(4);
    expect(mirroredVehicles.filter((v) => v.imageUrl !== null)).toHaveLength(4);
    expect(
      mirroredVehicles.every(
        (v) => v.imageUrl === null || v.imageUrl.startsWith("/api/inventory-photos/m/"),
      ),
    ).toBe(true);
  });

  test("single-yard 100%-photo site finishes in 1 GET + 1 POST with zero extra pagination", async () => {
    const cars: readonly SyntheticVehicle[] = [
      {
        vehicleId: "1",
        stockNumber: "000000000443",
        year: 2007,
        make: "GMC",
        model: "W4500",
        photoUrl: `${ORIGIN}/wp-content/uploads/2026/05/w4500.jpg`,
      },
      {
        vehicleId: "2",
        stockNumber: "000000000444",
        year: 2009,
        make: "Toyota",
        model: "Camry",
        photoUrl: `${ORIGIN}/wp-content/uploads/2026/05/camry.jpg`,
      },
    ];

    const singleYardConfig = makeConfig({
      locationParam: undefined,
      locationSelectName: undefined,
      photoPolicy: { kind: "direct-https", allowedHosts: ["example-yard.test"] },
      yards: [
        {
          code: "MAIN",
          name: "Single Yard",
          operator: "Single Yard",
          address: "1 Main",
          city: "Lincoln",
          state: "NE",
          stateName: "Nebraska",
          postalCode: "68507",
          lat: 40.87,
          lng: -96.62,
          websiteUrl: `${ORIGIN}/`,
          phone: "402-555-0199",
          email: null,
          initialMinimumCount: 1,
        },
      ],
    });

    const source = createYardConnectProSource(singleYardConfig);

    const recording: RecordedRun = {
      source: "upullitne",
      day: DAY,
      runId: "yc-single-fast",
      pages: [
        pageEntry({
          method: "GET",
          url: SEARCH_URL,
          requestBody: null,
          bodyText: renderBootstrapHtml({}),
        }),
        pageEntry({
          method: "POST",
          url: AJAX_URL,
          requestBody: ajaxRequestBody({}),
          bodyText: renderAjaxHtml({
            tableVehicles: cars,
            gridVehicles: cars.slice(0, 1),
            currentPage: 1,
            maxPage: 2,
            includeLocationCol: false,
          }),
        }),
      ],
    };

    const res = await Effect.runPromise(replayRecordedRun({ definition: source, recording }));
    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.vehicles).toHaveLength(2);
    expect(res.vehicles[0]?.vehicle.imageUrl).toBe(
      `${ORIGIN}/wp-content/uploads/2026/05/w4500.jpg`,
    );
  });

  test("keys strictly on data-stock-number: ignores data-vehicle-id churn and rejects cards lacking data-stock-number", async () => {
    const day1Cars: readonly SyntheticVehicle[] = [
      {
        vehicleId: "501",
        stockNumber: "000000026541",
        location: "Omaha North",
        year: 2001,
        make: "Chevrolet",
        model: "Silverado",
        photoUrl: null,
      },
      {
        vehicleId: "502",
        stockNumber: "000000025212",
        location: "Omaha North",
        year: 1975,
        make: "Chevrolet",
        model: "3 ton",
        photoUrl: null,
      },
      {
        vehicleId: "503",
        stockNumber: "000000026543",
        location: "Omaha North",
        year: 2010,
        make: "Toyota",
        model: "Camry",
        photoUrl: null,
      },
      {
        vehicleId: "504",
        stockNumber: "000000026544",
        location: "Omaha North",
        year: 2012,
        make: "Honda",
        model: "Civic",
        photoUrl: null,
      },
      // Missing data-stock-number even though data-vehicle-id="999" is present -> MUST be rejected!
      {
        vehicleId: "999",
        stockNumber: null,
        location: "Omaha North",
        year: 2014,
        make: "Ford",
        model: "Fusion",
        photoUrl: null,
      },
    ];

    // Day 2: every data-vehicle-id shifts completely, while data-stock-number is unchanged.
    const day2Cars: readonly SyntheticVehicle[] = day1Cars.slice(0, 4).map((c, idx) => ({
      ...c,
      vehicleId: String(9000 + idx),
    }));

    const source: SourceDefinition<YardConnectProRow, YardConnectProState> =
      createYardConnectProSource(makeConfig());

    const makeRec = (cars: readonly SyntheticVehicle[]): RecordedRun => ({
      source: "upullitne",
      day: DAY,
      runId: "yc-keying",
      pages: [
        pageEntry({
          method: "GET",
          url: SEARCH_URL,
          requestBody: null,
          bodyText: renderBootstrapHtml({
            locations: [{ value: "North", label: "Omaha North" }],
          }),
        }),
        pageEntry({
          method: "POST",
          url: AJAX_URL,
          requestBody: ajaxRequestBody({ locationParam: "location", locationValue: "North" }),
          bodyText: renderAjaxHtml({ tableVehicles: cars, gridVehicles: cars }),
        }),
      ],
    });

    const res1 = await Effect.runPromise(
      replayRecordedRun({ definition: source, recording: makeRec(day1Cars) }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res1.finalOutcome)).toBe(true);
    expect(res1.vehicles).toHaveLength(4);
    expect(res1.vehicles.some((e) => e.vehicle.vin.includes("999"))).toBe(false);
    expect(res1.vehicles.every((e) => VehicleKey.isSynthetic(e.vehicle.vin))).toBe(true);
    expect(
      res1.vehicles.some((e) => e.vehicle.vin === "~nv1:upullitne:NORTH:000000025212:g1"),
    ).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(res1.finalOutcome)) {
      expect(res1.finalOutcome.counts.rejected).toBe(1);
    }

    const res2 = await Effect.runPromise(
      replayRecordedRun({
        definition: source,
        recording: makeRec(day2Cars),
        priorState: {
          priorCountsByYard: new Map([["NORTH", 4]]),
          priorVehiclesByYard: new Map([["NORTH", res1.vehicles.map((e) => e.vehicle)]]),
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res2.finalOutcome)).toBe(true);
    expect(res2.vehicles.map((e) => e.vehicle.vin)).toEqual(
      res1.vehicles.map((e) => e.vehicle.vin),
    );
  });

  test("fails closed on cross-yard location misattribution and pagination page mismatch", async () => {
    const source = createYardConnectProSource(makeConfig());

    const wrongLocRecording: RecordedRun = {
      source: "upullitne",
      day: DAY,
      runId: "yc-wrong-loc",
      pages: [
        pageEntry({
          method: "GET",
          url: SEARCH_URL,
          requestBody: null,
          bodyText: renderBootstrapHtml({
            locations: [{ value: "North", label: "Omaha North" }],
          }),
        }),
        pageEntry({
          method: "POST",
          url: AJAX_URL,
          requestBody: ajaxRequestBody({ locationParam: "location", locationValue: "North" }),
          bodyText: renderAjaxHtml({
            tableVehicles: [
              {
                vehicleId: "1",
                stockNumber: "000000027001",
                location: "Des Moines",
                year: 2015,
                make: "Ford",
                model: "Focus",
                photoUrl: null,
              },
            ],
            gridVehicles: [
              {
                vehicleId: "1",
                stockNumber: "000000027001",
                location: "Des Moines",
                year: 2015,
                make: "Ford",
                model: "Focus",
                photoUrl: null,
              },
            ],
          }),
        }),
      ],
    };

    const wrongLocRes = await Effect.runPromise(
      replayRecordedRun({ definition: source, recording: wrongLocRecording }),
    );

    expect(ChunkRunOutcome.$is("Failed")(wrongLocRes.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(wrongLocRes.finalOutcome)) {
      const held = wrongLocRes.finalOutcome.outcomes[0];
      expect(held && VerifiedYardOutcomes.$is("KeptYard")(held)).toBe(true);
    }

    const pageMismatchRecording: RecordedRun = {
      source: "upullitne",
      day: DAY,
      runId: "yc-page-mismatch",
      pages: [
        pageEntry({
          method: "GET",
          url: SEARCH_URL,
          requestBody: null,
          bodyText: renderBootstrapHtml({
            locations: [{ value: "North", label: "Omaha North" }],
          }),
        }),
        pageEntry({
          method: "POST",
          url: AJAX_URL,
          requestBody: ajaxRequestBody({ locationParam: "location", locationValue: "North" }),
          bodyText: renderAjaxHtml({
            tableVehicles: [
              {
                vehicleId: "1",
                stockNumber: "000000027001",
                location: "Omaha North",
                year: 2015,
                make: "Ford",
                model: "Focus",
                photoUrl: null,
              },
              {
                vehicleId: "2",
                stockNumber: "000000027002",
                location: "Omaha North",
                year: 2016,
                make: "Ford",
                model: "Fusion",
                photoUrl: null,
              },
            ],
            gridVehicles: [
              {
                vehicleId: "1",
                stockNumber: "000000027001",
                location: "Omaha North",
                year: 2015,
                make: "Ford",
                model: "Focus",
                photoUrl: null,
              },
            ],
            currentPage: 1,
            maxPage: 2,
          }),
        }),
        pageEntry({
          method: "POST",
          url: AJAX_URL,
          requestBody: ajaxRequestBody({
            locationParam: "location",
            locationValue: "North",
            pageParamKey: "paged_yardconnect-global-1",
            pageNumber: 2,
          }),
          bodyText: renderAjaxHtml({
            tableVehicles: [
              {
                vehicleId: "1",
                stockNumber: "000000027001",
                location: "Omaha North",
                year: 2015,
                make: "Ford",
                model: "Focus",
                photoUrl: null,
              },
              {
                vehicleId: "2",
                stockNumber: "000000027002",
                location: "Omaha North",
                year: 2016,
                make: "Ford",
                model: "Fusion",
                photoUrl: null,
              },
            ],
            gridVehicles: [
              {
                vehicleId: "1",
                stockNumber: "000000027001",
                location: "Omaha North",
                year: 2015,
                make: "Ford",
                model: "Focus",
                photoUrl: null,
              },
            ],
            // Server ignored paged param and served page 1 again!
            currentPage: 1,
            maxPage: 2,
          }),
        }),
      ],
    };

    const mismatchRes = await Effect.runPromise(
      replayRecordedRun({ definition: source, recording: pageMismatchRecording }),
    );

    expect(ChunkRunOutcome.$is("Failed")(mismatchRes.finalOutcome)).toBe(true);
  });
});
