import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VehicleKey } from "@junkyard-index/inventory/vehicle-key";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import type { EnginePhotoMirror } from "../engine/photo-mirror.ts";
import type { IngestionDay, PageBody, SourceDefinition } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedPageEntry, type RecordedRun } from "../testing/replay.ts";
import {
  createYardConnectProSource,
  parseYardConnectAjaxResponse,
  parseYardConnectBootstrap,
  parseYardConnectDate,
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

function toPageBody(html: string): PageBody {
  return {
    finalUrl: AJAX_URL,
    status: 200,
    fetchedAt: 0,
    cache: { cfCacheStatus: null, ageSeconds: null },
    contentType: "text/html",
    bytes: html.length,
    body: html,
  };
}

interface SyntheticVehicle {
  readonly vehicleId: string;
  readonly stockNumber: string | null;
  readonly visibleStockText?: string | null;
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
  readonly includeVisibleStockCol?: boolean;
  readonly omitPagination?: boolean;
}): string {
  const includeLoc = options.includeLocationCol !== false;
  const includeVisibleStock = options.includeVisibleStockCol === true;

  const tableRows = options.tableVehicles
    .map((v) => {
      const thumb =
        v.photoUrl !== null && v.photoUrl !== undefined && v.stockNumber !== null
          ? `<span class="thumbnail-wrapper"><svg class="vehicle-thumbnail-icon" data-stock-number="${v.stockNumber}" data-full="${v.photoUrl}"></svg></span>`
          : `<span class="thumbnail-wrapper yardconnect-no-image-placeholder" aria-hidden="true"></span>`;

      const locCell = includeLoc ? `<td>${v.location ?? "Omaha North"}</td>` : "";
      const stockCell = includeVisibleStock ? `<td>${v.visibleStockText ?? ""}</td>` : "";

      return `<tr><td class="thumbnail">${thumb}</td>${locCell}${stockCell}<td>${v.make}</td><td>${v.model}</td><td>${v.year}</td><td>${v.color ?? "RED"}</td><td>${v.engine ?? "2.0L 4cyl"}</td><td>${v.row ?? "YARD 101"}</td><td>${v.dateSet ?? "12/30/26"}</td></tr>`;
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
        ? `<p class="yardconnect-card-details"><strong>Location:</strong> ${v.location ?? "Omaha North"}</p>`
        : "";

      const stockDetail =
        includeVisibleStock && v.visibleStockText
          ? `<p class="yardconnect-card-details"><strong>Stock:</strong> ${v.visibleStockText}</p>`
          : "";

      return `<div class="yardconnect-vehicle-card">
        <div class="yardconnect-vehicle-card-img custom-gallery ${imgCls}" data-vehicle-id="${v.vehicleId}"${stockAttr}>
          <img src="${imgSrc}" class="${mainImgCls}" data-full="${imgSrc}" alt="${v.year} ${v.make} ${v.model}">
          <div class="hidden-gallery" style="display: none;"></div>
        </div>
        <div class="yardconnect-vehicle-info">
          <h3 class="yardconnect-card-title">${v.year} ${v.make} ${v.model}</h3>
          ${locDetail}
          ${stockDetail}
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
    options.omitPagination === true || maxPage <= 1
      ? ""
      : `<div class="yardconnect-pagination"><span aria-current="page" class="page-numbers current">${currentPage}</span><a class="page-numbers" href="/wp-admin/admin-ajax.php?${paramKey}=${maxPage}">${maxPage}</a></div>`;

  return `<div class="yardconnect-vehicles-wrapper">
    <div class="yardconnect-vehicles-table-view">
      <table class="yardconnect-vehicles-table">
        <thead><tr><th class="thumbnail">Image</th>${includeLoc ? "<th>Location</th>" : ""}${includeVisibleStock ? "<th>Stock</th>" : ""}<th>Make</th><th>Model</th><th>Year</th><th>Color</th><th>Engine</th><th>Yard Row</th><th>Date Set</th></tr></thead>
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

  test("validates YardSmart ActiveStorage signed redirect URLs fail-closed", () => {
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
  });

  test("yard-specific forms require exactly one matching hidden lot on the configured origin", async () => {
    const config = makeConfig({
      searchPath: "yard-website",
      locationParam: "lot",
      locationSelectName: undefined,
    });

    const source = createYardConnectProSource(config);
    const { pages, initialState } = source.start();
    const [page] = pages;

    if (page === undefined) throw new Error("Expected a yard form");

    const input = '<input type="hidden" name="lot" value="North">';

    const read = async (fields: string) =>
      source.read(page, toPageBody(renderBootstrapHtml({}).replace("<body>", `<body>${fields}`)), {
        state: initialState,
      });

    for (const fields of [
      "",
      input.replace("North", "South"),
      input.replace("hidden", "text"),
      input + input,
    ]) {
      await expect(read(fields)).rejects.toThrow(/hidden location/u);
    }

    const outcome = await read(input);
    expect(outcome.next).toMatchObject([
      {
        yardCode: "NORTH",
        url: AJAX_URL,
        body: ajaxRequestBody({ locationParam: "lot", locationValue: "North" }),
      },
    ]);

    const offsite = createYardConnectProSource({
      ...config,
      yards: config.yards.map((yard) => ({ ...yard, websiteUrl: "https://other-host.test/form/" })),
    });

    expect(() => offsite.start()).toThrow(/inventory page/u);
  });

  test("parseYardConnectBootstrap validates nonce, origin, makes, and exact location dropdown parity", () => {
    const cfg = makeConfig();

    const ok = parseYardConnectBootstrap(
      renderBootstrapHtml({ locations: [{ value: "North", label: "Omaha North" }] }),
      cfg,
    );

    expect(ok).toEqual({ ajaxUrl: AJAX_URL, nonce: NONCE });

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

  test("parseYardConnectAjaxResponse handles empty notice, ignores visible Stock column/text, and fails closed on truncation", async () => {
    const empty = await parseYardConnectAjaxResponse(toPageBody("<p>No vehicles found.</p>"), {
      label: "Demo",
    });

    expect(empty.kind).toBe("empty");

    await expect(parseYardConnectAjaxResponse(toPageBody("0"), { label: "Demo" })).rejects.toThrow(
      /missing YardConnect table/i,
    );

    await expect(
      parseYardConnectAjaxResponse(
        toPageBody(
          `<table class="yardconnect-vehicles-table"><thead><tr><th>Make</th><th>Model</th><th>Year</th></tr></thead><tbody><tr><td>Ford</td><td>Focus</td><td>2015</td></tr>`,
        ),
        { label: "Demo" },
      ),
    ).rejects.toThrow(/truncated/i);

    const visibleStockHtml = renderAjaxHtml({
      includeVisibleStockCol: true,
      tableVehicles: [
        {
          vehicleId: "888",
          stockNumber: null,
          visibleStockText: "VISIBLE-888",
          year: 2014,
          make: "Ford",
          model: "Fusion",
          photoUrl: null,
        },
      ],
      gridVehicles: [
        {
          vehicleId: "888",
          stockNumber: null,
          visibleStockText: "VISIBLE-888",
          year: 2014,
          make: "Ford",
          model: "Fusion",
          photoUrl: null,
        },
      ],
    });

    const parsed = await parseYardConnectAjaxResponse(toPageBody(visibleStockHtml), {
      label: "Demo",
    });

    expect(parsed.kind).toBe("populated");

    if (parsed.kind === "populated") {
      expect(parsed.tableRows[0]?.stockNumber).toBeNull();
      expect(parsed.gridCards[0]?.stockNumber).toBeNull();
    }
  });
});

describe("YardConnect Pro engine execution", () => {
  test("selectively paginates only non-photo pages, fetches ALL yard grid pages before photo mirroring, and never leaks yardsmartapp.com", async () => {
    const photo1 = signedRailsUrl("blob-p1");
    const photo2 = signedRailsUrl("blob-p2");
    const photo3 = signedRailsUrl("blob-p3");
    const photo4 = signedRailsUrl("blob-p4");

    // 6 cars across 3 pages (pageSize = 2):
    // Page 1: [0] non-photo, [1] photo
    // Page 2: [2] photo,     [3] photo   -> SKIPPED (all have data-stock-number in Table View)
    // Page 3: [4] non-photo, [5] photo   -> FETCHED BEFORE any photo mirroring runs
    const allSix: readonly SyntheticVehicle[] = [
      {
        vehicleId: "101",
        stockNumber: "000000027101",
        year: 2015,
        make: "Land Rover",
        model: "Range Rover Evoque",
        color: "BLK",
        photoUrl: null,
      },
      {
        vehicleId: "102",
        stockNumber: "000000027102",
        year: 2012,
        make: "Ford",
        model: "Escape",
        color: "SILVER",
        photoUrl: photo1,
      },
      {
        vehicleId: "103",
        stockNumber: "000000027103",
        year: 2011,
        make: "Honda",
        model: "Civic",
        color: "BLUE",
        photoUrl: photo2,
      },
      {
        vehicleId: "104",
        stockNumber: "000000027104",
        year: 2010,
        make: "Toyota",
        model: "Camry",
        color: "WHITE",
        photoUrl: photo3,
      },
      {
        vehicleId: "105",
        stockNumber: "000000027105",
        year: 2014,
        make: "Chevrolet",
        model: "Cruze",
        color: "RED",
        photoUrl: null,
      },
      {
        vehicleId: "106",
        stockNumber: "000000027106",
        year: 2009,
        make: "Dodge",
        model: "Charger",
        color: "GRAY",
        photoUrl: photo4,
      },
    ];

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
    expect(vehiclesNoMirror.every((v) => v.imageUrl === null)).toBe(true);

    const byStock = new Map(vehiclesNoMirror.map((v) => [v.stockNumber ?? "", v]));
    const rover = byStock.get("000000027101");
    expect(rover?.vin).toBe("~nv1:upullitne:NORTH:000000027101:g1");
    expect(VehicleKey.isSynthetic(rover?.vin ?? "")).toBe(true);
    expect(rover?.make).toBe("Land Rover");
    expect(rover?.model).toBe("Range Rover Evoque");
    expect(rover?.color).toBe("Black");
    expect(rover?.availableDate).toBe("2026-12-30");

    // 2. With photoMirror: prove EVERY grid page POST finishes BEFORE the first photo mirror runs.
    const timeline: string[] = [];
    const mirroredSources: string[] = [];

    const mirror: EnginePhotoMirror = {
      preserve(req, month) {
        timeline.push("mirror");
        mirroredSources.push(req.sourceUrl);
        const hash = String(mirroredSources.length).padStart(64, "0");

        return Effect.succeed({
          kind: "preserved",
          imageUrl: `/api/inventory-photos/m/${month}/${hash}`,
        });
      },
    };

    const withMirror = await Effect.runPromise(
      replayRecordedRun({
        definition: source,
        recording,
        photoMirror: mirror,
        wrapFetch: (base) => async (input, init) => {
          const method = (init?.method ?? "GET").toUpperCase();
          const body = init?.body !== undefined && init.body !== null ? String(init.body) : "";
          timeline.push(
            method === "GET"
              ? "fetch:bootstrap"
              : body.includes("paged_yardconnect-global-1=3")
                ? "fetch:page3"
                : "fetch:page1",
          );

          return base(input, init);
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(withMirror.finalOutcome)).toBe(true);
    expect(timeline).toEqual([
      "fetch:bootstrap",
      "fetch:page1",
      "fetch:page3",
      "mirror",
      "mirror",
      "mirror",
      "mirror",
    ]);
    const mirroredVehicles = withMirror.vehicles.map((e) => e.vehicle);
    expect(mirroredVehicles).toHaveLength(6);
    expect(mirroredSources).toHaveLength(4);
    expect(mirroredVehicles.filter((v) => v.imageUrl !== null)).toHaveLength(4);
  });

  test("mid-crawl insertion triggers retryable census-drift and recovers cleanly on retry without losing shifted cars", async () => {
    const initialSix: readonly SyntheticVehicle[] = [
      {
        vehicleId: "1",
        stockNumber: "000000027101",
        year: 2015,
        make: "Ford",
        model: "Escape",
        photoUrl: null,
      },
      {
        vehicleId: "2",
        stockNumber: "000000027102",
        year: 2012,
        make: "Honda",
        model: "Civic",
        photoUrl: signedRailsUrl("drift-2"),
      },
      {
        vehicleId: "3",
        stockNumber: "000000027103",
        year: 2011,
        make: "Toyota",
        model: "Camry",
        photoUrl: signedRailsUrl("drift-3"),
      },
      {
        vehicleId: "4",
        stockNumber: "000000027104",
        year: 2010,
        make: "Dodge",
        model: "Charger",
        photoUrl: signedRailsUrl("drift-4"),
      },
      {
        vehicleId: "5",
        stockNumber: "000000027105",
        year: 2014,
        make: "Chevrolet",
        model: "Cruze",
        photoUrl: null,
      },
      {
        vehicleId: "6",
        stockNumber: "000000027106",
        year: 2009,
        make: "Subaru",
        model: "Outback",
        photoUrl: signedRailsUrl("drift-6"),
      },
    ];

    const insertedCar: SyntheticVehicle = {
      vehicleId: "0",
      stockNumber: "000000027100",
      year: 2019,
      make: "Jeep",
      model: "Wrangler",
      photoUrl: signedRailsUrl("drift-0"),
    };

    // Inserting a car at index 0 shifts every car down by 1 (so 27105 moves from index 4 to index 5).
    const afterInsertSeven: readonly SyntheticVehicle[] = [insertedCar, ...initialSix];

    const recording: RecordedRun = {
      source: "upullitne",
      day: DAY,
      runId: "yc-census-drift",
      pages: [
        // Attempt 1: bootstrap + page 1 (6 cars) + page 3 (drifted to 7 cars -> census-drift!)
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
            tableVehicles: initialSix,
            gridVehicles: initialSix.slice(0, 2),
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
            tableVehicles: afterInsertSeven,
            gridVehicles: afterInsertSeven.slice(4, 6),
            currentPage: 3,
            maxPage: 4,
          }),
        }),
        // Attempt 2: clean restart with stable 7-car table (no-photo cars at index 1 on page 1 and index 5 on page 3)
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
            tableVehicles: afterInsertSeven,
            gridVehicles: afterInsertSeven.slice(0, 2),
            currentPage: 1,
            maxPage: 4,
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
            tableVehicles: afterInsertSeven,
            gridVehicles: afterInsertSeven.slice(4, 6),
            currentPage: 3,
            maxPage: 4,
          }),
        }),
      ],
    };

    const source = createYardConnectProSource(makeConfig());
    const res = await Effect.runPromise(replayRecordedRun({ definition: source, recording }));

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.retryLaterCount).toBe(1);
    expect(res.warnings.some((w) => /census drift/i.test(w))).toBe(true);
    expect(res.vehicles).toHaveLength(7);
    expect(res.vehicles.map((e) => e.vehicle.stockNumber).sort()).toEqual([
      "000000027100",
      "000000027101",
      "000000027102",
      "000000027103",
      "000000027104",
      "000000027105",
      "000000027106",
    ]);
  });

  const singleYardConfig = makeConfig({
    locationParam: undefined,
    locationSelectName: undefined,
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

  test("single-yard forms reject mixed-case location fields", () => {
    for (const field of [
      '<select name="LoCaTiOn"></select>',
      '<input type="hidden" name="LOT" value="North">',
    ]) {
      const html = renderBootstrapHtml({}).replace("<body>", `<body>${field}`);
      expect(() => parseYardConnectBootstrap(html, singleYardConfig)).toThrow(/location/u);
    }
  });

  test("single-yard listings reject location columns and card labels even without values", async () => {
    const source = createYardConnectProSource(singleYardConfig);
    const { pages, initialState } = source.start();
    const [form] = pages;

    if (form === undefined) throw new Error("Expected a search form");

    const { next, state } = await source.read(form, toPageBody(renderBootstrapHtml({})), {
      state: initialState,
    });

    const page = next?.[0];

    if (page === undefined || state === undefined) throw new Error("Expected a listing request");

    const cars = [
      {
        vehicleId: "1",
        stockNumber: "000000000443",
        year: 2007,
        make: "GMC",
        model: "W4500",
        location: "",
      },
    ];

    const html = renderAjaxHtml({ tableVehicles: cars, gridVehicles: cars });
    const read = (listing: string) => source.read(page, toPageBody(listing), { state });

    await expect(read(html)).rejects.toThrow(/location column/u);
    await expect(
      read(html.replace("<th>Location</th>", "").replace("<td></td>", "")),
    ).rejects.toThrow(/location label/u);
  });

  test("single-yard 100%-photo site finishes in 1 GET + 1 POST with zero extra pagination", async () => {
    const cars: readonly SyntheticVehicle[] = [
      {
        vehicleId: "1",
        stockNumber: "000000000443",
        year: 2007,
        make: "GMC",
        model: "W4500",
        photoUrl: signedRailsUrl("single-1"),
      },
      {
        vehicleId: "2",
        stockNumber: "000000000444",
        year: 2009,
        make: "Toyota",
        model: "Camry",
        photoUrl: signedRailsUrl("single-2"),
      },
    ];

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
    expect(res.requestsServed).toBe(2);
    expect(res.vehicles).toHaveLength(2);
  });

  test("keys strictly on data-stock-number: ignores data-vehicle-id and visible Stock column/text, and rejects cards lacking data-stock-number", async () => {
    const day1Cars: readonly SyntheticVehicle[] = [
      {
        vehicleId: "501",
        stockNumber: "000000026541",
        visibleStockText: "VISIBLE-WRONG-1",
        year: 2001,
        make: "Chevrolet",
        model: "Silverado",
        photoUrl: null,
      },
      {
        vehicleId: "502",
        stockNumber: "000000025212",
        visibleStockText: "VISIBLE-WRONG-2",
        year: 1975,
        make: "Chevrolet",
        model: "3 ton",
        photoUrl: null,
      },
      {
        vehicleId: "503",
        stockNumber: "000000026543",
        visibleStockText: "VISIBLE-WRONG-3",
        year: 2010,
        make: "Toyota",
        model: "Camry",
        photoUrl: null,
      },
      {
        vehicleId: "504",
        stockNumber: "000000026544",
        visibleStockText: "VISIBLE-WRONG-4",
        year: 2012,
        make: "Honda",
        model: "Civic",
        photoUrl: null,
      },
      // Missing data-stock-number despite visible Stock text and data-vehicle-id="999" -> MUST reject!
      {
        vehicleId: "999",
        stockNumber: null,
        visibleStockText: "VISIBLE-ONLY-999",
        year: 2014,
        make: "Ford",
        model: "Fusion",
        photoUrl: null,
      },
    ];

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
          bodyText: renderAjaxHtml({
            tableVehicles: cars,
            gridVehicles: cars,
            includeVisibleStockCol: true,
          }),
        }),
      ],
    });

    const res1 = await Effect.runPromise(
      replayRecordedRun({ definition: source, recording: makeRec(day1Cars) }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res1.finalOutcome)).toBe(true);
    expect(res1.vehicles).toHaveLength(4);
    expect(res1.vehicles.some((e) => e.vehicle.vin.includes("VISIBLE"))).toBe(false);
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

  test("catches and holds duplicate data-stock-number across a photo car and a different no-photo car (same page and cross-page)", async () => {
    const cars: readonly SyntheticVehicle[] = [
      {
        vehicleId: "1",
        stockNumber: "000000027001",
        year: 2015,
        make: "Ford",
        model: "Fusion",
        photoUrl: signedRailsUrl("dup-photo"),
      },
      {
        vehicleId: "2",
        stockNumber: "000000027001",
        year: 2018,
        make: "Subaru",
        model: "Outback",
        row: "YARD 202",
        photoUrl: null,
      },
      {
        vehicleId: "3",
        stockNumber: "000000027003",
        year: 2011,
        make: "Honda",
        model: "Civic",
        photoUrl: null,
      },
      {
        vehicleId: "4",
        stockNumber: "000000027004",
        year: 2012,
        make: "Toyota",
        model: "Camry",
        photoUrl: signedRailsUrl("ok-4"),
      },
      {
        vehicleId: "5",
        stockNumber: "000000027005",
        year: 2013,
        make: "Dodge",
        model: "Charger",
        photoUrl: signedRailsUrl("ok-5"),
      },
      {
        vehicleId: "6",
        stockNumber: "000000027006",
        year: 2014,
        make: "Chevrolet",
        model: "Cruze",
        photoUrl: signedRailsUrl("ok-6"),
      },
      {
        vehicleId: "7",
        stockNumber: "000000027007",
        year: 2016,
        make: "Nissan",
        model: "Altima",
        photoUrl: signedRailsUrl("ok-7"),
      },
    ];

    const source = createYardConnectProSource(makeConfig());

    // 1. Same-page: photo car [0] and no-photo car [1] share data-stock-number on page 1.
    const samePageRec: RecordedRun = {
      source: "upullitne",
      day: DAY,
      runId: "yc-photo-nophoto-dup-same",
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
    };

    const sameRes = await Effect.runPromise(
      replayRecordedRun({ definition: source, recording: samePageRec }),
    );

    expect(ChunkRunOutcome.$is("Complete")(sameRes.finalOutcome)).toBe(true);
    expect(sameRes.vehicles.some((e) => e.vehicle.stockNumber === "000000027001")).toBe(false);
    expect(sameRes.vehicles).toHaveLength(5);

    if (ChunkRunOutcome.$is("Complete")(sameRes.finalOutcome)) {
      expect(sameRes.finalOutcome.counts.duplicates).toBe(2);
    }

    // 2. Cross-page: photo car on page 1 and no-photo car on page 2 share data-stock-number.
    const crossCars: readonly SyntheticVehicle[] = [
      ...cars.slice(0, 1),
      ...cars.slice(3, 7),
      ...cars.slice(1, 3),
    ];

    const crossPageRec: RecordedRun = {
      source: "upullitne",
      day: DAY,
      runId: "yc-photo-nophoto-dup-cross",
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
            tableVehicles: crossCars,
            gridVehicles: crossCars.slice(0, 5),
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
            tableVehicles: crossCars,
            gridVehicles: crossCars.slice(5, 7),
            currentPage: 2,
            maxPage: 2,
          }),
        }),
      ],
    };

    const crossRes = await Effect.runPromise(
      replayRecordedRun({ definition: source, recording: crossPageRec }),
    );

    expect(ChunkRunOutcome.$is("Complete")(crossRes.finalOutcome)).toBe(true);
    expect(crossRes.vehicles.some((e) => e.vehicle.stockNumber === "000000027001")).toBe(false);
    expect(crossRes.vehicles).toHaveLength(5);

    if (ChunkRunOutcome.$is("Complete")(crossRes.finalOutcome)) {
      expect(crossRes.finalOutcome.counts.duplicates).toBe(2);
    }
  });

  test("fails closed on missing pagination or rows needing stock numbers past maxPage", async () => {
    const source = createYardConnectProSource(makeConfig());

    const fourCars: readonly SyntheticVehicle[] = [
      {
        vehicleId: "1",
        stockNumber: "000000027001",
        year: 2015,
        make: "Ford",
        model: "Focus",
        photoUrl: signedRailsUrl("p1"),
      },
      {
        vehicleId: "2",
        stockNumber: "000000027002",
        year: 2014,
        make: "Honda",
        model: "Civic",
        photoUrl: signedRailsUrl("p2"),
      },
      {
        vehicleId: "3",
        stockNumber: "000000027003",
        year: 2013,
        make: "Toyota",
        model: "Camry",
        photoUrl: signedRailsUrl("p3"),
      },
      {
        vehicleId: "4",
        stockNumber: "000000027004",
        year: 2012,
        make: "Dodge",
        model: "Charger",
        photoUrl: null,
      },
    ];

    const missingPaginationRec: RecordedRun = {
      source: "upullitne",
      day: DAY,
      runId: "yc-missing-pagination",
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
            tableVehicles: fourCars,
            gridVehicles: fourCars.slice(0, 2),
            omitPagination: true,
          }),
        }),
      ],
    };

    const missingRes = await Effect.runPromise(
      replayRecordedRun({ definition: source, recording: missingPaginationRec }),
    );

    expect(ChunkRunOutcome.$is("Failed")(missingRes.finalOutcome)).toBe(true);

    const sixCars: readonly SyntheticVehicle[] = [
      ...fourCars.slice(0, 3),
      {
        vehicleId: "4",
        stockNumber: "000000027004",
        year: 2012,
        make: "Dodge",
        model: "Charger",
        photoUrl: signedRailsUrl("p4"),
      },
      {
        vehicleId: "5",
        stockNumber: "000000027005",
        year: 2011,
        make: "Chevrolet",
        model: "Cruze",
        photoUrl: signedRailsUrl("p5"),
      },
      {
        vehicleId: "6",
        stockNumber: "000000027006",
        year: 2010,
        make: "Subaru",
        model: "Legacy",
        photoUrl: null,
      },
    ];

    // Row index 5 requires page 3 (pageSize = 2), but pagination advertises maxPage = 2.
    const pastMaxPageRec: RecordedRun = {
      source: "upullitne",
      day: DAY,
      runId: "yc-past-max-page",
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
            tableVehicles: sixCars,
            gridVehicles: sixCars.slice(0, 2),
            currentPage: 1,
            maxPage: 2,
          }),
        }),
      ],
    };

    const pastMaxRes = await Effect.runPromise(
      replayRecordedRun({ definition: source, recording: pastMaxPageRec }),
    );

    expect(ChunkRunOutcome.$is("Failed")(pastMaxRes.finalOutcome)).toBe(true);
  });

  test("fails closed on positional card/row mismatch (YMM title mismatch or yard row mismatch)", async () => {
    const source = createYardConnectProSource(makeConfig());

    const makeMismatchRec = (
      tableCar: SyntheticVehicle,
      gridCar: SyntheticVehicle,
      runId: string,
    ): RecordedRun => ({
      source: "upullitne",
      day: DAY,
      runId,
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
            tableVehicles: [tableCar],
            gridVehicles: [gridCar],
          }),
        }),
      ],
    });

    const baseCar: SyntheticVehicle = {
      vehicleId: "1",
      stockNumber: "000000027001",
      year: 2015,
      make: "Ford",
      model: "Focus",
      row: "YARD 101",
      photoUrl: null,
    };

    const titleMismatchRes = await Effect.runPromise(
      replayRecordedRun({
        definition: source,
        recording: makeMismatchRec(
          baseCar,
          { ...baseCar, year: 2016, make: "Honda", model: "Civic" },
          "yc-title-mismatch",
        ),
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(titleMismatchRes.finalOutcome)).toBe(true);

    const rowMismatchRes = await Effect.runPromise(
      replayRecordedRun({
        definition: source,
        recording: makeMismatchRec(baseCar, { ...baseCar, row: "YARD 999" }, "yc-row-mismatch"),
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(rowMismatchRes.finalOutcome)).toBe(true);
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
                year: 2015,
                make: "Ford",
                model: "Focus",
                photoUrl: null,
              },
              {
                vehicleId: "2",
                stockNumber: "000000027002",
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
                year: 2015,
                make: "Ford",
                model: "Focus",
                photoUrl: null,
              },
              {
                vehicleId: "2",
                stockNumber: "000000027002",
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
                year: 2015,
                make: "Ford",
                model: "Focus",
                photoUrl: null,
              },
            ],
            // Server ignored paged param and served page 1 again.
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
