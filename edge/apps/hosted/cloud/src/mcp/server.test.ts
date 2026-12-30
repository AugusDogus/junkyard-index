import { PgliteClient } from "@effect/sql-pglite";
import { createYardPoints } from "@junkyard-index/search/yard-point";
import { expect, test } from "bun:test";
import { Effect } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import { createCrawlerPublication } from "../migrations/crawler-publication.ts";
import { verifyFromYardPoints } from "../migrations/verify-from-yard-points.ts";
import { createDefaultCountReceipt } from "../migrations/default-count-receipt.ts";
import {
  addLegacyInventoryPaths,
  createDirectorySitemaps,
} from "../migrations/directory-sitemap.ts";
import { createInventory } from "../migrations/inventory.ts";
import { createNativeYardDirectory } from "../migrations/native-yard-directory.ts";
import { addPublicationClock } from "../migrations/publication-clock.ts";
import { indexSearchFilters } from "../migrations/search-filters.ts";
import { indexSearchGeoPoint } from "../migrations/search-geo-point.ts";
import { addVehicleSpecFilters } from "../migrations/search-vehicle-specs.ts";
import { addYardLastSeenAt } from "../migrations/yard-last-seen-at.ts";
import { createSearchVisibility } from "../migrations/search-visibility.ts";
import { createSearch } from "../migrations/search.ts";
import { createSourceCensus } from "../migrations/source-census.ts";
import { createYardPageContexts } from "../migrations/yard-page-context.ts";
import { createMcpRateLimiter } from "./rate-limit.ts";
import { handleMcpHttpRequest, type McpServerOptions } from "./server.ts";
import { MCP_APP_MIME_TYPE, MCP_WIDGET_URIS } from "./widgets.ts";

const setupDatabase = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`CREATE TABLE effect_sql_migrations (migration_id integer PRIMARY KEY)`;
  yield* sql`INSERT INTO effect_sql_migrations(migration_id) SELECT generate_series(1, 37)`;
  yield* createInventory;
  yield* createDirectorySitemaps;
  yield* addLegacyInventoryPaths;
  yield* createCrawlerPublication;
  yield* addPublicationClock;
  yield* createYardPageContexts;
  yield* createNativeYardDirectory;
  yield* createSearch;
  yield* indexSearchFilters;
  yield* indexSearchGeoPoint;
  yield* addVehicleSpecFilters;
  yield* addYardLastSeenAt;
  yield* createDefaultCountReceipt;
  yield* verifyFromYardPoints;
  yield* createYardPoints;
  yield* createSearchVisibility;
  yield* createSourceCensus;

  const now = Date.now() - 60_000;
  const sha = "a".repeat(64);

  const publications = [
    { source: "row52", publishedAt: now },
    { source: "wrenchapart", publishedAt: now },
  ];

  yield* sql`INSERT INTO inventory.search_visibility(singleton, captured_at, owner_hidden, publications)
    VALUES (true, ${now}, '[]'::jsonb, ${JSON.stringify(publications)}::jsonb)`;

  yield* sql`INSERT INTO inventory.yard_page_publication(singleton, context_sha256, facts_sha256, captured_at, pages, taxonomy)
    VALUES (true, ${sha}, ${sha}, ${now}, 2, '[{"name":"Honda","slug":"honda","key":"HONDA","models":[]}]'::jsonb)`;

  yield* sql`INSERT INTO inventory.native_yard_directory(singleton, inputs, committed_at, taxonomy, catalog)
    VALUES (true, '[]'::jsonb, ${now}, '[]'::jsonb, '{"hubs":[],"makes":[],"chains":[],"legacyPypPaths":[]}'::jsonb)`;

  yield* sql`INSERT INTO inventory.yard(source, code, name, city, state, lat, lng, updated_at) VALUES
    ('row52', '101', 'Pick-n-Pull Stockton', 'Stockton', 'CA', 37.9577, -121.2908, ${now}),
    ('wrenchapart', 'belton', 'Wrench-A-Part Belton', 'Belton', 'TX', 31.0560, -97.4645, ${now})`;

  const stocktonContext = {
    yard: {
      source: "row52",
      code: "101",
      name: "Pick-n-Pull Stockton",
      city: "Stockton",
      state: "CA",
      operator: "Pick-n-Pull",
      lat: 37.9577,
      lng: -121.2908,
      address: "3915 E Mariposa Rd",
      postalCode: "95215",
      phone: "(209) 555-0101",
      website: { kind: "provider", href: "https://www.row52.com" },
      mapsUrl: "https://maps.google.com/?q=37.9577,-121.2908",
      appleMapsUrl: "https://maps.apple.com/?ll=37.9577,-121.2908",
      service: "Self-service",
      headline: "Pick-n-Pull Stockton",
      count: 2,
      check: { at: now, lastArrivalAt: now },
      publishedAt: now,
      departedAt: null,
      path: {
        slug: "pick-n-pull-stockton",
        href: "/junkyards/california/pick-n-pull-stockton",
        region: { name: "California", slug: "california", abbr: "CA", country: "US" },
      },
      dormant: null,
    },
    checkedAt: now,
    checkUnknown: false,
    nearby: [],
    chain: { name: "Pick-n-Pull", href: "/chains/pick-n-pull", yards: 48 },
  };

  const beltonContext = {
    yard: {
      source: "wrenchapart",
      code: "belton",
      name: "Wrench-A-Part Belton",
      city: "Belton",
      state: "TX",
      operator: "Wrench-A-Part",
      lat: 31.056,
      lng: -97.4645,
      address: "555 Industrial Way",
      postalCode: "76513",
      phone: "(254) 555-0199",
      website: { kind: "yard", href: "https://www.wrenchapart.com" },
      mapsUrl: "https://maps.google.com/?q=31.056,-97.4645",
      appleMapsUrl: "https://maps.apple.com/?ll=31.056,-97.4645",
      service: "Self-service",
      headline: "Wrench-A-Part Belton",
      count: 1,
      check: { at: now, lastArrivalAt: now },
      publishedAt: now,
      departedAt: null,
      path: {
        slug: "wrench-a-part-belton",
        href: "/junkyards/texas/wrench-a-part-belton",
        region: { name: "Texas", slug: "texas", abbr: "TX", country: "US" },
      },
      dormant: null,
    },
    checkedAt: now,
    checkUnknown: false,
    nearby: [],
    chain: { name: "Wrench-A-Part", href: "/chains/wrench-a-part", yards: 4 },
  };

  yield* sql`INSERT INTO inventory.native_yard_context(path, source, code, context) VALUES
    ('/junkyards/california/pick-n-pull-stockton', 'row52', '101', ${JSON.stringify(stocktonContext)}::jsonb),
    ('/junkyards/texas/wrench-a-part-belton', 'wrenchapart', 'belton', ${JSON.stringify(beltonContext)}::jsonb)`;

  yield* sql`INSERT INTO inventory.vehicle(
      vin, source, location_code, location_name, location_city, state, state_abbr,
      year, make, model, source_model, trim, engine, transmission, color, section, "row", space,
      image_url, lat, lng, available_date, observed_arrival_at, first_seen_at, last_seen_at
    ) VALUES
      ('1HGCM82633A004352', 'row52', '101', 'Pick-n-Pull Stockton', 'Stockton', 'California', 'CA',
       2014, 'Honda', 'Civic', 'CIVIC', 'EX-L', '1.8L I4', 'Manual', 'Blue', 'Import', '14', '2',
       '/api/yard-photos/pnp/civic.jpg', 37.9577, -121.2908, '2026-12-18', ${now - 86400000}, ${now - 86400000}, ${now}),
      ('2HGFA16588H512345', 'row52', '101', 'Pick-n-Pull Stockton', 'Stockton', 'California', 'CA',
       2013, 'Honda', 'Civic', 'CIVIC', 'Sport', '1.8L I4', 'Automatic', 'Silver', 'Import', '9', '5',
       NULL, 37.9577, -121.2908, '2026-12-17', ${now - 172800000}, ${now - 172800000}, ${now}),
      ('1FTFW1ET4DFC12345', 'wrenchapart', 'belton', 'Wrench-A-Part Belton', 'Belton', 'Texas', 'TX',
       2013, 'Ford', 'F-150', 'F-150', 'XLT', '3.5L V6 Turbo', 'Automatic', 'White', 'Trucks', '22', '1',
       NULL, 31.056, -97.4645, '2026-12-19', ${now - 43200000}, ${now - 43200000}, ${now}),
      ('1FAFP42X04F123456', 'wrenchapart', 'belton', 'Wrench-A-Part Belton', 'Belton', 'Texas', 'TX',
       2004, 'Ford', 'Mustang', 'MUSTANG', 'GT', '4.6L V8', 'Manual', 'Red', 'Domestic', '5', '3',
       NULL, 31.056, -97.4645, '2026-12-19', ${now - 43200000}, ${now - 43200000}, ${now}),
      ('WDDGF54X09R300001', 'wrenchapart', 'belton', 'Wrench-A-Part Belton', 'Belton', 'Texas', 'TX',
       2014, 'Mercedes-Benz', 'C 300', 'C 300', NULL, '3.5L V6', 'Automatic', 'Silver', 'Import', '6', '1',
       NULL, 31.056, -97.4645, '2026-12-19', ${now - 43200000}, ${now - 43200000}, ${now}),
      ('WDDGF54X09R300002', 'wrenchapart', 'belton', 'Wrench-A-Part Belton', 'Belton', 'Texas', 'TX',
       2014, 'Mercedes-Benz', 'C 300', 'C CLASS', 'C 300', '3.5L V6', 'Automatic', 'Black', 'Import', '6', '2',
       NULL, 31.056, -97.4645, '2026-12-19', ${now - 43200000}, ${now - 43200000}, ${now}),
      ('WDDZF4JB0HA300003', 'wrenchapart', 'belton', 'Wrench-A-Part Belton', 'Belton', 'Texas', 'TX',
       2017, 'Mercedes-Benz', 'E 300', 'E 300', NULL, '2.0L I4', 'Automatic', 'Gray', 'Import', '6', '3',
       NULL, 31.056, -97.4645, '2026-12-19', ${now - 43200000}, ${now - 43200000}, ${now}),
      ('WDBNG75J05A300004', 'wrenchapart', 'belton', 'Wrench-A-Part Belton', 'Belton', 'Texas', 'TX',
       2005, 'Mercedes-Benz', 'S 500', 'S 500', NULL, '5.0L V8', 'Automatic', 'Black', 'Import', '6', '4',
       NULL, 31.056, -97.4645, '2026-12-19', ${now - 43200000}, ${now - 43200000}, ${now}),
      ('WDDNG71X09A300005', 'wrenchapart', 'belton', 'Wrench-A-Part Belton', 'Belton', 'Texas', 'TX',
       2011, 'Mercedes-Benz', 'S 550', 'S 550', NULL, '5.5L V8', 'Automatic', 'White', 'Import', '6', '5',
       NULL, 31.056, -97.4645, '2026-12-19', ${now - 43200000}, ${now - 43200000}, ${now}),
      ('2C3LA63H47H300006', 'wrenchapart', 'belton', 'Wrench-A-Part Belton', 'Belton', 'Texas', 'TX',
       2007, 'Chrysler', '300C', '300C', NULL, '5.7L V8', 'Automatic', 'Silver', 'Domestic', '7', '1',
       NULL, 31.056, -97.4645, '2026-12-19', ${now - 43200000}, ${now - 43200000}, ${now}),
      ('2C3LA63H48H300007', 'wrenchapart', 'belton', 'Wrench-A-Part Belton', 'Belton', 'Texas', 'TX',
       2008, 'Chrysler', '300 C', '300 C', NULL, '5.7L V8', 'Automatic', 'Black', 'Domestic', '7', '2',
       NULL, 31.056, -97.4645, '2026-12-19', ${now - 43200000}, ${now - 43200000}, ${now}),
      ('1GCEC14H0SZ300008', 'wrenchapart', 'belton', 'Wrench-A-Part Belton', 'Belton', 'Texas', 'TX',
       1995, 'Chevrolet', 'C/K 1500', 'C/K 1500', 'Base', '4.3L V6', 'Automatic', 'Red', 'Trucks', '22', '2',
       NULL, 31.056, -97.4645, '2026-12-19', ${now - 43200000}, ${now - 43200000}, ${now}),
      ('SALME15499A300009', 'wrenchapart', 'belton', 'Wrench-A-Part Belton', 'Belton', 'Texas', 'TX',
       2009, 'Land Rover', 'Range Rover', 'RANGE ROVER', 'HSE', '4.4L V8', 'Automatic', 'Black', 'Import', '8', '1',
       NULL, 31.056, -97.4645, '2026-12-19', ${now - 43200000}, ${now - 43200000}, ${now}),
      ('1B3LC56K58N300010', 'wrenchapart', 'belton', 'Wrench-A-Part Belton', 'Belton', 'Texas', 'TX',
       2008, 'Dodge', 'Avenger', 'AVENGER', 'SXT', '2.4L I4', 'Automatic', 'Silver', 'Domestic', '8', '2',
       NULL, 31.056, -97.4645, '2026-12-19', ${now - 43200000}, ${now - 43200000}, ${now}),
      ('4T1CE38P64U300011', 'wrenchapart', 'belton', 'Wrench-A-Part Belton', 'Belton', 'Texas', 'TX',
       2004, 'Toyota', 'Solara', 'SOLARA', 'SLE', '3.3L V6', 'Automatic', 'White', 'Import', '8', '3',
       NULL, 31.056, -97.4645, '2026-12-19', ${now - 43200000}, ${now - 43200000}, ${now}),
      ('1FTSS34L08D300012', 'wrenchapart', 'belton', 'Wrench-A-Part Belton', 'Belton', 'Texas', 'TX',
       2008, 'Ford', 'E-350', 'E-350', 'Super Duty', '5.4L V8', 'Automatic', 'White', 'Trucks', '22', '3',
       NULL, 31.056, -97.4645, '2026-12-19', ${now - 43200000}, ${now - 43200000}, ${now}),
      ('WDDNG56X07A300013', 'wrenchapart', 'belton', 'Wrench-A-Part Belton', 'Belton', 'Texas', 'TX',
       2007, 'Mercedes-Benz', 'S 350', 'S 350', NULL, '3.5L V6', 'Automatic', 'Silver', 'Import', '8', '4',
       NULL, 31.056, -97.4645, '2026-12-19', ${now - 43200000}, ${now - 43200000}, ${now}),
      ('1GCDC14K0RZ300014', 'wrenchapart', 'belton', 'Wrench-A-Part Belton', 'Belton', 'Texas', 'TX',
       1994, 'Chevrolet', 'C-1500', 'C-1500', 'Cheyenne', '5.7L V8', 'Automatic', 'Blue', 'Trucks', '22', '4',
       NULL, 31.056, -97.4645, '2026-12-19', ${now - 43200000}, ${now - 43200000}, ${now}),
      ('1GCHG35R021300015', 'wrenchapart', 'belton', 'Wrench-A-Part Belton', 'Belton', 'Texas', 'TX',
       2002, 'Chevrolet', 'G-3500', 'G-3500', NULL, '5.7L V8', 'Automatic', 'White', 'Trucks', '22', '5',
       NULL, 31.056, -97.4645, '2026-12-19', ${now - 43200000}, ${now - 43200000}, ${now}),
      ('1GCGC34K0TZ300016', 'wrenchapart', 'belton', 'Wrench-A-Part Belton', 'Belton', 'Texas', 'TX',
       1996, 'Chevrolet', 'C-3500', 'C-3500', 'Cheyenne', '5.7L V8', 'Automatic', 'Blue', 'Trucks', '22', '6',
       NULL, 31.056, -97.4645, '2026-12-19', ${now - 43200000}, ${now - 43200000}, ${now}),
      ('1GCGC24K0SZ300017', 'wrenchapart', 'belton', 'Wrench-A-Part Belton', 'Belton', 'Texas', 'TX',
       1995, 'Chevrolet', 'C-2500', 'C-2500', 'Silverado', '5.7L V8', 'Automatic', 'Red', 'Trucks', '22', '7',
       NULL, 31.056, -97.4645, '2026-12-19', ${now - 43200000}, ${now - 43200000}, ${now})`;

  const civic1Card = {
    objectID: "1HGCM82633A004352",
    source: "row52",
    vin: "1HGCM82633A004352",
    year: 2014,
    make: "Honda",
    model: "Civic",
    sourceModel: "CIVIC",
    color: "Blue",
    trim: "EX-L",
    transmission: "Manual",
    engine: "1.8L I4",
    imageUrl: "/api/yard-photos/pnp/civic.jpg",
    stockNumber: "S101",
    detailsUrl: null,
    locationCode: "101",
    locationName: "Pick-n-Pull Stockton",
    locationCity: "Stockton",
    stateAbbr: "CA",
    section: "Import",
    row: "14",
    space: "2",
    missingSinceAt: null,
    isMissing: false,
    arrivalDate: { kind: "yard", date: "2026-12-18" },
    _geoloc: { lat: 37.9577, lng: -121.2908 },
    state: "CA",
  };

  const civic2Card = {
    objectID: "2HGFA16588H512345",
    source: "row52",
    vin: "2HGFA16588H512345",
    year: 2013,
    make: "Honda",
    model: "Civic",
    sourceModel: "CIVIC",
    color: "Silver",
    trim: "LX",
    transmission: "Automatic",
    engine: "1.8L I4",
    imageUrl: null,
    stockNumber: "S102",
    detailsUrl: null,
    locationCode: "101",
    locationName: "Pick-n-Pull Stockton",
    locationCity: "Stockton",
    stateAbbr: "CA",
    section: "Import",
    row: "9",
    space: "5",
    missingSinceAt: null,
    isMissing: false,
    arrivalDate: { kind: "yard", date: "2026-12-17" },
    _geoloc: { lat: 37.9577, lng: -121.2908 },
    state: "CA",
  };

  const f150Card = {
    objectID: "1FTFW1ET4DFC12345",
    source: "wrenchapart",
    vin: "1FTFW1ET4DFC12345",
    year: 2013,
    make: "Ford",
    model: "F-150",
    sourceModel: "F150",
    color: "White",
    trim: "XLT",
    transmission: "Automatic",
    engine: "3.5L V6 Turbo",
    imageUrl: null,
    stockNumber: "W201",
    detailsUrl: null,
    locationCode: "belton",
    locationName: "Wrench-A-Part Belton",
    locationCity: "Belton",
    stateAbbr: "TX",
    section: "Trucks",
    row: "22",
    space: "1",
    missingSinceAt: null,
    isMissing: false,
    arrivalDate: { kind: "yard", date: "2026-12-19" },
    _geoloc: { lat: 31.056, lng: -97.4645 },
    state: "TX",
  };

  yield* sql`INSERT INTO search.vehicle(
      vin, search_vin, source, location_code, service, make, make_aliases, year, color,
      known, arrival_ts, first_seen, alert_eligible, vin_tokens, search_tokens, words, card,
      drivetrain, transmission_kind, engine_specs, trim_lower
    ) VALUES
      ('1HGCM82633A004352', '1HGCM82633A004352', 'row52', '101', 'self_service', 'Honda', ARRAY['honda'], 2014, 'Blue',
       1, 1797638400, 1797638400, true, ARRAY['1'], ARRAY['2014','honda','civic','ex-l','blue'], to_tsvector('simple', '2014 honda civic ex-l blue'), ${JSON.stringify(civic1Card)}::jsonb,
       'FWD', 'Manual', ARRAY['4-Cylinder'], 'ex-l'),
      ('2HGFA16588H512345', '2HGFA16588H512345', 'row52', '101', 'self_service', 'Honda', ARRAY['honda'], 2013, 'Silver',
       1, 1797552000, 1797552000, true, ARRAY['2'], ARRAY['2013','honda','civic','lx','silver'], to_tsvector('simple', '2013 honda civic lx silver'), ${JSON.stringify(civic2Card)}::jsonb,
       'FWD', 'Automatic', ARRAY['4-Cylinder'], 'lx'),
      ('1FTFW1ET4DFC12345', '1FTFW1ET4DFC12345', 'wrenchapart', 'belton', 'self_service', 'Ford', ARRAY['ford'], 2013, 'White',
       1, 1797724800, 1797724800, true, ARRAY['1'], ARRAY['2013','ford','f150','f-150','xlt','white'], to_tsvector('simple', '2013 ford f150 f-150 xlt white'), ${JSON.stringify(f150Card)}::jsonb,
       '4WD', 'Automatic', ARRAY['Turbo','V6'], 'xlt')`;
});

const stubZip = (zip: string) => {
  if (zip === "95215") {
    return Effect.succeed({
      kind: "ok" as const,
      lat: 37.9577,
      lng: -121.2908,
      label: "Stockton, CA",
    });
  }

  if (zip === "76513") {
    return Effect.succeed({
      kind: "ok" as const,
      lat: 31.056,
      lng: -97.4645,
      label: "Belton, TX",
    });
  }

  return Effect.succeed({ kind: "invalid" as const });
};

const stubDecodeVin = (vin: string) => {
  if (vin.toUpperCase() === "1HGCM82633A004352") {
    return Effect.succeed({
      ok: true as const,
      result: {
        vin: "1HGCM82633A004352",
        year: 2014,
        make: "Honda",
        model: "Civic",
        trim: "EX-L",
        engine: "1.8L I4",
        transmission: "5-Speed Manual",
        driveType: "FWD",
        bodyClass: "Sedan/Saloon",
        fuelType: "Gasoline",
        checkDigitValid: true,
        source: "cache_plus_vpic" as const,
        latencyMs: 12,
      },
    });
  }

  return Effect.succeed({
    ok: false as const,
    status: 400 as const,
    body: {
      code: "invalid_vin" as const,
      error: "Enter a valid 17-character VIN.",
    },
  });
};

function callMcp(request: Request, options?: McpServerOptions) {
  return handleMcpHttpRequest(options).pipe(
    Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(request)),
    Effect.map((response) => HttpServerResponse.toWeb(response)),
  );
}

function postJsonRpc(body: string, headers: Record<string, string> = {}) {
  return new Request("https://junkyardindex.com/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "cf-connecting-ip": "203.0.113.10",
      ...headers,
    },
    body,
  });
}

test("MCP Streamable HTTP protocol: OPTIONS, GET 405, initialize, notifications, tools/list, resources/read", async () => {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const limiter = createMcpRateLimiter();

      const preflight = yield* callMcp(
        new Request("https://junkyardindex.com/mcp", { method: "OPTIONS" }),
        { rateLimiter: limiter },
      );

      const getRes = yield* callMcp(
        new Request("https://junkyardindex.com/mcp", { method: "GET" }),
        { rateLimiter: limiter },
      );

      const initRes = yield* callMcp(
        postJsonRpc(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: "2025-06-18" },
          }),
        ),
        { rateLimiter: limiter },
      );

      const notifRes = yield* callMcp(
        postJsonRpc(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "notifications/initialized",
          }),
        ),
        { rateLimiter: limiter },
      );

      const listToolsRes = yield* callMcp(
        postJsonRpc(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/list",
          }),
        ),
        { rateLimiter: limiter },
      );

      const listResourcesRes = yield* callMcp(
        postJsonRpc(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 3,
            method: "resources/list",
          }),
        ),
        { rateLimiter: limiter },
      );

      const readWidgetRes = yield* callMcp(
        postJsonRpc(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 4,
            method: "resources/read",
            params: { uri: MCP_WIDGET_URIS.vehicleResults },
          }),
        ),
        { rateLimiter: limiter },
      );

      return {
        preflightStatus: preflight.status,
        preflightCors: preflight.headers.get("access-control-allow-origin"),
        getStatus: getRes.status,
        getAllow: getRes.headers.get("allow"),
        initStatus: initRes.status,
        initBody: yield* Effect.promise(() => initRes.json()),
        notifStatus: notifRes.status,
        toolsBody: yield* Effect.promise(() => listToolsRes.json()),
        resourcesBody: yield* Effect.promise(() => listResourcesRes.json()),
        widgetBody: yield* Effect.promise(() => readWidgetRes.json()),
      };
    }).pipe(Effect.provide(PgliteClient.layer({})), Effect.scoped),
  );

  expect(result.preflightStatus).toBe(204);
  expect(result.preflightCors).toBe("*");
  expect(result.getStatus).toBe(405);
  expect(result.getAllow).toBe("POST, OPTIONS");
  expect(result.initStatus).toBe(200);
  expect(result.initBody.result.protocolVersion).toBe("2025-06-18");
  expect(result.initBody.result.serverInfo.name).toBe("junkyard-index");
  expect(result.notifStatus).toBe(202);

  const tools = result.toolsBody.result.tools;
  expect(tools.map((t: { name: string }) => t.name)).toEqual([
    "search_salvage_vehicles",
    "find_nearby_junkyards",
    "get_yard_inventory",
    "decode_salvage_vin",
  ]);

  for (const tool of tools) {
    expect(tool.annotations.readOnlyHint).toBe(true);
    expect(tool.annotations.destructiveHint).toBe(false);
    expect(tool._meta.ui.resourceUri).toStartWith("ui://junkyard-index/");
    expect(tool._meta["openai/outputTemplate"]).toBe(tool._meta.ui.resourceUri);
    expect(tool.description.toLowerCase()).not.toContain("cli");
    expect(Object.keys(tool.inputSchema.properties)).not.toContain("page");
    expect(Object.keys(tool.inputSchema.properties)).not.toContain("offset");
  }

  expect(result.resourcesBody.result.resources.length).toBe(3);
  const widgetContent = result.widgetBody.result.contents[0];
  expect(widgetContent.mimeType).toBe(MCP_APP_MIME_TYPE);
  expect(widgetContent.text).toContain("window.openai");
  expect(widgetContent.text).toContain("ui/notifications/tool-result");
  expect(widgetContent.text).toContain("Set Arrival Alert (7-day free trial)");
});

test("MCP tools/call executes all 4 database-backed tools with UTMs, zero-hit eBay fallback, and strict guardrails", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupDatabase;
      const limiter = createMcpRateLimiter({ maxToolCalls: 100 });

      const options: McpServerOptions = {
        rateLimiter: limiter,
        toolDeps: {
          ebayCampaignId: "5339999999",
          resolveZip: stubZip,
          decodeVin: stubDecodeVin,
        },
      };

      // 1. search_salvage_vehicles with spec filters + ZIP
      const searchRes = yield* callMcp(
        postJsonRpc(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 10,
            method: "tools/call",
            params: {
              name: "search_salvage_vehicles",
              arguments: {
                make: "Honda",
                model: "Civic",
                transmission: "Manual",
                zip: "95215",
                radius_miles: 50,
              },
            },
          }),
        ),
        options,
      );

      const searchJson = yield* Effect.promise(() => searchRes.json());
      const searchData = searchJson.result.structuredContent;
      expect(searchData.totalMatches).toBe(1);
      expect(searchData.vehicles[0].vin).toBe("1HGCM82633A004352");
      expect(searchData.vehicles[0].row).toBe("14");
      expect(searchData.vehicles[0].photoUrl).toBe(
        "https://junkyardindex.com/api/yard-photos/pnp/civic.jpg",
      );
      expect(searchData.vehicles[0].yardUrl).toContain("utm_source=chatgpt");
      expect(searchData.vehicles[0].yardUrl).toContain("utm_medium=mcp_plugin");
      expect(searchData.vehicles[0].yardUrl).toContain("utm_campaign=search_salvage_vehicles");
      expect(searchData.links.arrivalAlertUrl).toContain("https://junkyardindex.com/pricing");
      expect(searchData.links.partBountyUrl).toContain("https://junkyardindex.com/bounties");

      // 2. Zero-hit search returns eBay Motors affiliate fallback
      const zeroRes = yield* callMcp(
        postJsonRpc(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 11,
            method: "tools/call",
            params: {
              name: "search_salvage_vehicles",
              arguments: {
                make: "Porsche",
                model: "911",
              },
            },
          }),
        ),
        options,
      );

      const zeroJson = yield* Effect.promise(() => zeroRes.json());
      expect(zeroJson.result.structuredContent.totalMatches).toBe(0);
      expect(zeroJson.result.structuredContent.links.ebayFallbackUrl).toContain(
        "campid=5339999999",
      );

      // 3. Anti-scraping guardrails reject unknown pagination parameter & >20 limit
      const badPageRes = yield* callMcp(
        postJsonRpc(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 12,
            method: "tools/call",
            params: {
              name: "search_salvage_vehicles",
              arguments: { query: "Civic", page: 2 },
            },
          }),
        ),
        options,
      );

      const badPageJson = yield* Effect.promise(() => badPageRes.json());
      expect(badPageJson.result.isError).toBe(true);

      const highLimitRes = yield* callMcp(
        postJsonRpc(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 13,
            method: "tools/call",
            params: {
              name: "search_salvage_vehicles",
              arguments: { query: "Civic", limit: 100 },
            },
          }),
        ),
        options,
      );

      const highLimitJson = yield* Effect.promise(() => highLimitRes.json());
      expect(highLimitJson.result.isError).toBe(true);

      // 4. find_nearby_junkyards by ZIP
      const yardsRes = yield* callMcp(
        postJsonRpc(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 14,
            method: "tools/call",
            params: {
              name: "find_nearby_junkyards",
              arguments: { zip: "95215", radius_miles: 50 },
            },
          }),
        ),
        options,
      );

      const yardsJson = yield* Effect.promise(() => yardsRes.json());
      expect(yardsJson.result.structuredContent.totalYards).toBe(1);
      expect(yardsJson.result.structuredContent.yards[0].slug).toBe("pick-n-pull-stockton");
      expect(yardsJson.result.structuredContent.yards[0].chainName).toBe("Pick-n-Pull");
      expect(yardsJson.result.structuredContent.yards[0].yardUrl).toContain(
        "utm_campaign=find_nearby_junkyards",
      );

      // 5. get_yard_inventory by slug with make filter
      const yardInvRes = yield* callMcp(
        postJsonRpc(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 15,
            method: "tools/call",
            params: {
              name: "get_yard_inventory",
              arguments: { yard: "pick-n-pull-stockton", make: "Honda" },
            },
          }),
        ),
        options,
      );

      const yardInvJson = yield* Effect.promise(() => yardInvRes.json());
      expect(yardInvJson.result.structuredContent.matchedCount).toBe(2);
      expect(yardInvJson.result.structuredContent.yard.name).toBe("Pick-n-Pull Stockton");
      expect(yardInvJson.result.structuredContent.topMakes[0]).toEqual({ make: "Honda", count: 2 });

      // 5b. get_yard_inventory matches spaced and joined alphanumeric model filters symmetrically
      for (const model of ["f150", "f 150"]) {
        const res = yield* callMcp(
          postJsonRpc(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 150,
              method: "tools/call",
              params: {
                name: "get_yard_inventory",
                arguments: { yard: "wrench-a-part-belton", model },
              },
            }),
          ),
          options,
        );

        const body = yield* Effect.promise(() => res.json());
        expect(body.result.structuredContent.matchedCount).toBe(1);
      }

      // 5c. get_yard_inventory model filter checks model/source_model only, never trim
      for (const [yard, model] of [
        ["wrench-a-part-belton", "GT"],
        ["pick-n-pull-stockton", "sport"],
      ] as const) {
        const res = yield* callMcp(
          postJsonRpc(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 151,
              method: "tools/call",
              params: {
                name: "get_yard_inventory",
                arguments: { yard, model },
              },
            }),
          ),
          options,
        );

        const body = yield* Effect.promise(() => res.json());
        expect(body.result.structuredContent.matchedCount).toBe(0);
      }

      // 5d. get_yard_inventory evaluates dl codes per field: 300c / 300 c match Chrysler 300C
      // and 300 C | 300 C (never Mercedes C 300 | C 300), while 300e / 500s / 550s exclude
      // Mercedes E 300 / S 500 / S 550.
      for (const model of ["300c", "300 c"]) {
        const res = yield* callMcp(
          postJsonRpc(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 152,
              method: "tools/call",
              params: {
                name: "get_yard_inventory",
                arguments: { yard: "wrench-a-part-belton", model },
              },
            }),
          ),
          options,
        );

        const body = yield* Effect.promise(() => res.json());
        expect(body.result.structuredContent.matchedCount).toBe(2);
        expect(
          body.result.structuredContent.vehicles.map((v: { vin: string }) => v.vin).sort(),
        ).toEqual(["2C3LA63H47H300006", "2C3LA63H48H300007"]);
      }

      for (const model of ["300e", "300 e", "500s", "500 s", "550s", "550 s"]) {
        const res = yield* callMcp(
          postJsonRpc(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 153,
              method: "tools/call",
              params: {
                name: "get_yard_inventory",
                arguments: { yard: "wrench-a-part-belton", model },
              },
            }),
          ),
          options,
        );

        const body = yield* Effect.promise(() => res.json());
        expect([model, body.result.structuredContent.matchedCount]).toEqual([model, 0]);
      }

      // 5e. get_yard_inventory restores slash-punctuation models (C/K 1500) via model/source_model
      // ILIKE and partial hyphenated models (F-1, F-15) via zero-exact-hit per-field fallback.
      const ckRes = yield* callMcp(
        postJsonRpc(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 154,
            method: "tools/call",
            params: {
              name: "get_yard_inventory",
              arguments: { yard: "wrench-a-part-belton", model: "C/K 1500" },
            },
          }),
        ),
        options,
      );

      const ckBody = yield* Effect.promise(() => ckRes.json());
      expect(ckBody.result.structuredContent.matchedCount).toBe(1);
      expect(ckBody.result.structuredContent.vehicles.map((v: { vin: string }) => v.vin)).toEqual([
        "1GCEC14H0SZ300008",
      ]);

      for (const [partialModel, expectedVin] of [
        ["F-1", "1FTFW1ET4DFC12345"],
        ["F-15", "1FTFW1ET4DFC12345"],
      ] as const) {
        const partialRes = yield* callMcp(
          postJsonRpc(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 155,
              method: "tools/call",
              params: {
                name: "get_yard_inventory",
                arguments: { yard: "wrench-a-part-belton", model: partialModel },
              },
            }),
          ),
          options,
        );

        const partialBody = yield* Effect.promise(() => partialRes.json());
        expect([partialModel, partialBody.result.structuredContent.matchedCount]).toEqual([
          partialModel,
          1,
        ]);
        expect(
          partialBody.result.structuredContent.vehicles.map((v: { vin: string }) => v.vin),
        ).toEqual([expectedVin]);
      }

      // 5f. Zero-hit fallback in get_yard_inventory never falls back to single-character typo
      // deletions (Ranger != Range Rover, Aveo != Avenger, Soul != Solara, ES350 != E-350/S 350)
      // and keeps g 35 / g35 and 3-digit codes (g 350, c 350, c 250) excluding 4-digit Chevrolet
      // G-3500, C-3500, and C-2500 rows symmetrically with joined forms.
      for (const zeroHitModel of [
        "Ranger",
        "Aveo",
        "Soul",
        "ES350",
        "ES 350",
        "g 35",
        "g35",
        "g 350",
        "g350",
        "c 350",
        "c350",
        "c 250",
        "c250",
      ]) {
        const res = yield* callMcp(
          postJsonRpc(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 156,
              method: "tools/call",
              params: {
                name: "get_yard_inventory",
                arguments: { yard: "wrench-a-part-belton", model: zeroHitModel },
              },
            }),
          ),
          options,
        );

        const body = yield* Effect.promise(() => res.json());
        expect([zeroHitModel, body.result.structuredContent.matchedCount]).toEqual([
          zeroHitModel,
          0,
        ]);
      }

      // 6. decode_salvage_vin with matching donor count
      const vinRes = yield* callMcp(
        postJsonRpc(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 16,
            method: "tools/call",
            params: {
              name: "decode_salvage_vin",
              arguments: { vin: "1HGCM82633A004352", zip: "95215" },
            },
          }),
        ),
        options,
      );

      const vinJson = yield* Effect.promise(() => vinRes.json());
      expect(vinJson.result.structuredContent.decoded.make).toBe("Honda");
      expect(vinJson.result.structuredContent.decoded.model).toBe("Civic");
      expect(vinJson.result.structuredContent.liveDonorCount).toBe(2);
      expect(vinJson.result.structuredContent.links.searchUrl).toContain(
        "utm_campaign=decode_salvage_vin",
      );
    }).pipe(Effect.provide(PgliteClient.layer({})), Effect.scoped),
  );
}, 30_000);

test("MCP server enforces per-IP rate limits and handles malformed JSON-RPC cleanly", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const limiter = createMcpRateLimiter({
        windowMs: 60_000,
        maxGeneralRequests: 10,
        maxToolCalls: 2,
      });

      const badJsonRes = yield* callMcp(postJsonRpc("{not-json"), { rateLimiter: limiter });
      expect(badJsonRes.status).toBe(400);
      const badJsonBody = yield* Effect.promise(() => badJsonRes.json());
      expect(badJsonBody.error.code).toBe(-32700);

      const unknownMethodRes = yield* callMcp(
        postJsonRpc(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "unknown/method" })),
        { rateLimiter: limiter },
      );

      const unknownMethodBody = yield* Effect.promise(() => unknownMethodRes.json());
      expect(unknownMethodBody.error.code).toBe(-32601);

      // Exhaust tool_call bucket (limit 2)
      for (const id of [2, 3]) {
        const res = yield* callMcp(
          postJsonRpc(
            JSON.stringify({
              jsonrpc: "2.0",
              id,
              method: "tools/call",
              params: { name: "decode_salvage_vin", arguments: { vin: "SHORT" } },
            }),
          ),
          { rateLimiter: limiter, toolDeps: { decodeVin: stubDecodeVin } },
        );

        expect(res.status).toBe(200);
      }

      const throttled = yield* callMcp(
        postJsonRpc(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: { name: "decode_salvage_vin", arguments: { vin: "SHORT" } },
          }),
        ),
        { rateLimiter: limiter, toolDeps: { decodeVin: stubDecodeVin } },
      );

      expect(throttled.status).toBe(429);
      expect(Number(throttled.headers.get("retry-after"))).toBeGreaterThan(0);
      const throttledBody = yield* Effect.promise(() => throttled.json());
      expect(throttledBody.error.code).toBe(-32000);
    }).pipe(Effect.provide(PgliteClient.layer({})), Effect.scoped),
  );
});
