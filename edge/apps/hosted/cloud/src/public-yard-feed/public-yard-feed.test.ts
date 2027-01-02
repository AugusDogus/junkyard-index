import { PgliteClient } from "@effect/sql-pglite";
import { expect, test } from "bun:test";
import { Clock, Effect, Schema } from "effect";
import { HttpServerResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import { isBuyerRead } from "../infrastructure/marketing-ingress.ts";
import {
  addLegacyInventoryPaths,
  createDirectorySitemaps,
} from "../migrations/directory-sitemap.ts";
import { createYardPoints } from "@junkyard-index/search/yard-point";
import { createSearch } from "../migrations/search.ts";
import {
  createVisibility,
  hideSources,
  publishEverySource,
} from "../search-visibility-fixtures.ts";
import { createInventory } from "../migrations/inventory.ts";
import { createNativeYardDirectory } from "../migrations/native-yard-directory.ts";
import { addYardLastSeenAt } from "../migrations/yard-last-seen-at.ts";
import { createYardPageContexts } from "../migrations/yard-page-context.ts";
import { PublicYardFeed } from "./contract.ts";
import { checkPublicFeedRateLimit, createPublicFeedRateLimiter } from "./rate-limit.ts";
import {
  clampFeedLimit,
  normalizeFeedSort,
  parseFeedYear,
  parseInternalYardFeedSlug,
  parsePublicYardFeedSlug,
  readPublicYardFeed,
  resolvePublicDetailsUrl,
  resolvePublicPhotoUrls,
} from "./response.ts";

test("parsePublicYardFeedSlug and parseInternalYardFeedSlug validate canonical slugs", () => {
  expect(parsePublicYardFeedSlug("/api/public/yards/leblancs-auto-bennington/feed")).toBe(
    "leblancs-auto-bennington",
  );
  expect(parsePublicYardFeedSlug("/api/public/yards/M-And-K-Used-Auto-Parts/feed")).toBe(
    "m-and-k-used-auto-parts",
  );
  expect(parsePublicYardFeedSlug("/api/public/yards//feed")).toBeNull();
  expect(parsePublicYardFeedSlug("/api/public/yards/bad_slug!/feed")).toBeNull();
  expect(parsePublicYardFeedSlug("/api/public/yards/%ZZ/feed")).toBeNull();
  expect(parsePublicYardFeedSlug("/api/public/yards/leblancs-auto-bennington")).toBeNull();

  expect(parseInternalYardFeedSlug("/internal/public-yard-feed/biloxi-auto-recycling")).toBe(
    "biloxi-auto-recycling",
  );
  expect(parseInternalYardFeedSlug("/internal/public-yard-feed/a/b")).toBeNull();
});

test("limit, year, and sort query helpers clamp cleanly", () => {
  expect(clampFeedLimit(null)).toBe(24);
  expect(clampFeedLimit("0")).toBe(24);
  expect(clampFeedLimit("-5")).toBe(24);
  expect(clampFeedLimit("12")).toBe(12);
  expect(clampFeedLimit("60")).toBe(60);
  expect(clampFeedLimit("250")).toBe(60);

  expect(parseFeedYear(null)).toBeNull();
  expect(parseFeedYear("2018")).toBe(2018);
  expect(parseFeedYear("99")).toBeNull();
  expect(parseFeedYear("1800")).toBeNull();

  expect(normalizeFeedSort(null)).toBe("newest");
  expect(normalizeFeedSort("year_desc")).toBe("year_desc");
  expect(normalizeFeedSort("year_asc")).toBe("year_asc");
  expect(normalizeFeedSort("random")).toBe("newest");
});

test("resolvePublicPhotoUrls builds WebP proxy and absolute R2 URLs safely", () => {
  expect(resolvePublicPhotoUrls(null)).toEqual({ photoUrl: null, photoFallbackUrl: null });
  expect(resolvePublicPhotoUrls("javascript:alert(1)")).toEqual({
    photoUrl: null,
    photoFallbackUrl: null,
  });

  const r2 = resolvePublicPhotoUrls("/donor-photos/abc123.jpg");
  expect(r2.photoUrl).toBe("https://junkyardindex.com/donor-photos/abc123.jpg");

  const external = resolvePublicPhotoUrls(
    "https://d1vnbry5hm94g5.cloudfront.net/ZY/WD/DF/FG/I-T.jpg",
  );

  expect(external.photoUrl).toContain("https://wsrv.nl/?");
  expect(external.photoUrl).toContain("output=webp");
  expect(external.photoFallbackUrl).toBe(
    "https://d1vnbry5hm94g5.cloudfront.net/ZY/WD/DF/FG/I-T.jpg",
  );
});

test("resolvePublicDetailsUrl rewrites broken URG links and keeps unaffected links", () => {
  expect(
    resolvePublicDetailsUrl("https://tilghmansautoparts.com/used-parts/ACURA/ILX/UI0212/2017"),
  ).toBe("https://tilghmansautoparts.com/used-parts/ACURA/ILX/#UI0212");

  expect(
    resolvePublicDetailsUrl("https://dentonauto.com/used-parts/FORD/FORD_F150_PICKUP/AD6756/2018"),
  ).toBe("https://dentonauto.com/used-parts/FORD/FORD_F150_PICKUP/#AD6756");

  expect(
    resolvePublicDetailsUrl(
      "https://alliedautowrecking.com/parts/FORD/FORD_F350SD_PICKUP/26G091/2002",
    ),
  ).toBe("https://alliedautowrecking.com/parts/FORD/FORD_F350SD_PICKUP/26G091/2002");

  expect(resolvePublicDetailsUrl("https://leblancsauto.hollanderstores.com/")).toBe(
    "https://leblancsauto.hollanderstores.com/",
  );
  expect(resolvePublicDetailsUrl(null)).toBeNull();
});

test("rate limiter enforces 60 requests per minute per client IP", () => {
  const limiter = createPublicFeedRateLimiter(3);
  const headers = { "cf-connecting-ip": "203.0.113.10" };
  const baseMs = 1_700_000_000_000;

  expect(checkPublicFeedRateLimit(headers, baseMs, limiter).allowed).toBe(true);
  expect(checkPublicFeedRateLimit(headers, baseMs + 100, limiter).allowed).toBe(true);
  expect(checkPublicFeedRateLimit(headers, baseMs + 200, limiter).allowed).toBe(true);

  const blocked = checkPublicFeedRateLimit(headers, baseMs + 300, limiter);
  expect(blocked.allowed).toBe(false);
  expect(blocked.retryAfterSeconds).toBeGreaterThanOrEqual(59);

  // Separate client IP is unaffected
  expect(
    checkPublicFeedRateLimit({ "cf-connecting-ip": "203.0.113.11" }, baseMs + 300, limiter).allowed,
  ).toBe(true);

  // Window resets after 60s
  expect(checkPublicFeedRateLimit(headers, baseMs + 60_001, limiter).allowed).toBe(true);
});

test("PublicYardFeed schema validates lean zero-PII response and ingress allows only public feed", () => {
  const feed = Schema.decodeUnknownSync(PublicYardFeed)({
    yard: {
      slug: "leblancs-auto-bennington",
      name: "LeBlanc's Auto",
      address: "37 Willow Rd",
      city: "Bennington",
      state: "VT",
      postalCode: "05201",
      phone: "(802) 442-2308",
      hours: null,
      service: "Full-service",
      mapsUrl: "https://www.google.com/maps/search/?api=1&query=LeBlancs+Auto",
      appleMapsUrl: "https://maps.apple.com/?q=LeBlancs+Auto",
      vehicleCount: 548,
      photoCount: 534,
      topMakes: [{ make: "Subaru", count: 84 }],
      updatedAt: 1797765057591,
      jyiUrl: "https://junkyardindex.com/junkyards/vermont/leblancs-auto-bennington",
      email: "owner@example.com",
      source: "hollanderstores",
    },
    vehicles: [
      {
        vin: "4S4BSANC5H3210001",
        year: 2017,
        make: "Subaru",
        model: "Outback",
        trim: "2.5i Limited",
        engine: "2.5L H4",
        transmission: "CVT",
        color: "Green",
        stockNumber: "VT1001",
        photoUrl: "https://wsrv.nl/?url=https%3A%2F%2Fexample.com%2F1.jpg&w=640&q=78&output=webp",
        photoFallbackUrl: "https://example.com/1.jpg",
        section: null,
        row: null,
        space: null,
        addedAt: 1797500761,
        detailsUrl: "https://leblancsauto.hollanderstores.com/",
      },
    ],
    meta: {
      matchedCount: 548,
      limit: 24,
      query: null,
      make: null,
      year: null,
      photosOnly: false,
      sort: "newest",
      generatedAt: "2026-12-21T11:00:00.000Z",
    },
  });

  expect(feed.yard.slug).toBe("leblancs-auto-bennington");
  expect("email" in feed.yard).toBe(false);
  expect("source" in feed.yard).toBe(false);

  expect(isBuyerRead("/api/public/yards/leblancs-auto-bennington/feed", new Set())).toBe(true);
  expect(isBuyerRead("/yard-preview/leblancs-auto-bennington", new Set())).toBe(false);
  expect(isBuyerRead("/api/yard-preview/leblancs-auto-bennington", new Set())).toBe(false);
});

test("readPublicYardFeed q filter matches spaced and joined alphanumeric model codes symmetrically without prefix false positives", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE effect_sql_migrations (migration_id integer PRIMARY KEY)`;
      yield* sql`INSERT INTO effect_sql_migrations(migration_id) SELECT generate_series(1, 37)`;
      yield* createInventory;
      yield* createVisibility;
      yield* createSearch;
      yield* createYardPoints;
      yield* createDirectorySitemaps;
      yield* addLegacyInventoryPaths;
      yield* createYardPageContexts;
      yield* createNativeYardDirectory;
      yield* addYardLastSeenAt;

      const now = Date.now() - 60_000;
      const sha = "a".repeat(64);

      yield* sql`INSERT INTO inventory.yard_page_publication(singleton, context_sha256, facts_sha256, captured_at, pages, taxonomy)
        VALUES (true, ${sha}, ${sha}, ${now}, 1, '[{"name":"Lexus","slug":"lexus","key":"LEXUS","models":[]}]'::jsonb)`;

      yield* sql`INSERT INTO inventory.native_yard_directory(singleton, inputs, committed_at, taxonomy, catalog)
        VALUES (true, '[]'::jsonb, ${now}, '[]'::jsonb, '{"hubs":[],"makes":[],"chains":[],"legacyPypPaths":[]}'::jsonb)`;

      yield* sql`INSERT INTO inventory.yard(source, code, name, city, state, lat, lng, updated_at) VALUES
        ('row52', '101', 'Pick-n-Pull Stockton', 'Stockton', 'CA', 37.9577, -121.2908, ${now}),
        ('wrenchapart', 'belton', 'Wrench-A-Part Belton', 'Belton', 'TX', 31.056, -97.4645, ${now})`;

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
          count: 8,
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

      const context = {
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
          count: 7,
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

      yield* sql`INSERT INTO inventory.native_yard_context(path, source, code, context) VALUES
        ('/junkyards/california/pick-n-pull-stockton', 'row52', '101', ${JSON.stringify(context)}::jsonb),
        ('/junkyards/texas/wrench-a-part-belton', 'wrenchapart', 'belton', ${JSON.stringify(beltonContext)}::jsonb)`;

      yield* sql`INSERT INTO inventory.vehicle(
          vin, source, location_code, location_name, location_city, state, state_abbr,
          year, make, model, source_model, trim, engine, transmission, color, lat, lng,
          observed_arrival_at, first_seen_at, last_seen_at
        ) VALUES
          ('JT8BD68S010200001', 'row52', '101', 'Pick-n-Pull Stockton', 'Stockton', 'California', 'CA',
           2001, 'Lexus', 'IS300', 'IS300', '300', '3.0L I6', 'Automatic', 'Silver', 37.9577, -121.2908,
           ${now - 1000}, ${now - 1000}, ${now}),
          ('JT8BD68S030200002', 'row52', '101', 'Pick-n-Pull Stockton', 'Stockton', 'California', 'CA',
           2003, 'Lexus', 'IS 300', 'IS 300', 'Base', '3.0L I6', 'Manual', 'Black', 37.9577, -121.2908,
           ${now - 2000}, ${now - 2000}, ${now}),
          ('WBAPH5C59BA200003', 'row52', '101', 'Pick-n-Pull Stockton', 'Stockton', 'California', 'CA',
           2011, 'BMW', '328i', '328I', 'xDrive', '3.0L I6', 'Automatic', 'Black', 37.9577, -121.2908,
           ${now - 3000}, ${now - 3000}, ${now}),
          ('WBA3D5C54EK200004', 'row52', '101', 'Pick-n-Pull Stockton', 'Stockton', 'California', 'CA',
           2014, 'BMW', '328d', '328D', 'Base', '2.0L I4', 'Automatic', 'White', 37.9577, -121.2908,
           ${now - 4000}, ${now - 4000}, ${now}),
          ('2C3CCABG0BH200005', 'row52', '101', 'Pick-n-Pull Stockton', 'Stockton', 'California', 'CA',
           2011, 'Chrysler', '300', '300', 'Base', '3.6L V6', 'Automatic', 'Black', 37.9577, -121.2908,
           ${now - 5000}, ${now - 5000}, ${now}),
          ('JNKCV51E06M200006', 'row52', '101', 'Pick-n-Pull Stockton', 'Stockton', 'California', 'CA',
           2006, 'Infiniti', 'G35', 'G35', 'Base', '3.5L V6', 'Automatic', 'Silver', 37.9577, -121.2908,
           ${now - 6000}, ${now - 6000}, ${now}),
          ('1GCHG35R021200007', 'row52', '101', 'Pick-n-Pull Stockton', 'Stockton', 'California', 'CA',
           2002, 'Chevrolet', 'G-3500', 'G-3500', NULL, '5.7L V8', 'Automatic', 'White', 37.9577, -121.2908,
           ${now - 7000}, ${now - 7000}, ${now}),
          ('WBAPH5C59BA200008', 'row52', '101', 'Pick-n-Pull Stockton', 'Stockton', 'California', 'CA',
           2010, 'BMW', '328', '328', 'Base', '3.0L I6', 'Automatic', 'Ivory', 37.9577, -121.2908,
           ${now - 8000}, ${now - 8000}, ${now}),
          ('WBABG1327WET20009', 'row52', '101', 'Pick-n-Pull Stockton', 'Stockton', 'California', 'CA',
           1998, 'BMW', '328 IS', '328 IS', NULL, '2.8L I6', 'Manual', 'Silver', 37.9577, -121.2908,
           ${now - 9000}, ${now - 9000}, ${now}),
          ('JHMRE4H52AC200010', 'row52', '101', 'Pick-n-Pull Stockton', 'Stockton', 'California', 'CA',
           2010, 'Honda', 'CR-V', 'CR-V', 'EX', '2.4L I4', 'Automatic', 'Blue', 37.9577, -121.2908,
           ${now - 10000}, ${now - 10000}, ${now}),
          ('JHMZF1C45BS200011', 'row52', '101', 'Pick-n-Pull Stockton', 'Stockton', 'California', 'CA',
           2011, 'Honda', 'CR-Z', 'CR-Z', 'EX', '1.5L I4', 'Manual', 'Violet', 37.9577, -121.2908,
           ${now - 11000}, ${now - 11000}, ${now}),
          ('2C3LA63H47H200012', 'row52', '101', 'Pick-n-Pull Stockton', 'Stockton', 'California', 'CA',
           2007, 'Chrysler', '300C', '300C', NULL, '5.7L V8', 'Automatic', 'Silver', 37.9577, -121.2908,
           ${now - 12000}, ${now - 12000}, ${now}),
          ('2C3CCABG0BH200013', 'row52', '101', 'Pick-n-Pull Stockton', 'Stockton', 'California', 'CA',
           2011, 'Chrysler', '300', '300', 'Base', '3.6L V6', 'Automatic', 'Champagne', 37.9577, -121.2908,
           ${now - 13000}, ${now - 13000}, ${now}),
          ('2C3CCABG0BH200014', 'row52', '101', 'Pick-n-Pull Stockton', 'Stockton', 'California', 'CA',
           2012, 'Chrysler', '300', '300', 'Touring', '3.6L V6', 'Automatic', 'Maroon', 37.9577, -121.2908,
           ${now - 14000}, ${now - 14000}, ${now}),
          ('2C3CCABG0BH200015', 'row52', '101', 'Pick-n-Pull Stockton', 'Stockton', 'California', 'CA',
           2010, 'Chrysler', '300', '300', 'C', '5.7L V8', 'Automatic', 'White', 37.9577, -121.2908,
           ${now - 15000}, ${now - 15000}, ${now}),
          ('WDDGF54X09R200016', 'row52', '101', 'Pick-n-Pull Stockton', 'Stockton', 'California', 'CA',
           2011, 'Mercedes-Benz', 'C-Class', 'C-CLASS', '300', '3.0L V6', 'Automatic', 'Black', 37.9577, -121.2908,
           ${now - 16000}, ${now - 16000}, ${now}),
          ('WDDGF54X09R200017', 'row52', '101', 'Pick-n-Pull Stockton', 'Stockton', 'California', 'CA',
           2013, 'Mercedes-Benz', 'C 300', 'C 300', NULL, '3.5L V6', 'Automatic', 'Silver', 37.9577, -121.2908,
           ${now - 17000}, ${now - 17000}, ${now}),
          ('WDDGF54X09R200018', 'row52', '101', 'Pick-n-Pull Stockton', 'Stockton', 'California', 'CA',
           2014, 'Mercedes-Benz', 'C 300', 'C CLASS', 'C 300', '3.5L V6', 'Automatic', 'White', 37.9577, -121.2908,
           ${now - 18000}, ${now - 18000}, ${now}),
          ('WDDZF4JB0HA200019', 'row52', '101', 'Pick-n-Pull Stockton', 'Stockton', 'California', 'CA',
           2017, 'Mercedes-Benz', 'E 300', 'E 300', NULL, '2.0L I4', 'Automatic', 'Gray', 37.9577, -121.2908,
           ${now - 19000}, ${now - 19000}, ${now}),
          ('WDBNG75J05A200020', 'row52', '101', 'Pick-n-Pull Stockton', 'Stockton', 'California', 'CA',
           2005, 'Mercedes-Benz', 'S 500', 'S 500', NULL, '5.0L V8', 'Automatic', 'Black', 37.9577, -121.2908,
           ${now - 20000}, ${now - 20000}, ${now}),
          ('WDDNG71X09A200021', 'row52', '101', 'Pick-n-Pull Stockton', 'Stockton', 'California', 'CA',
           2011, 'Mercedes-Benz', 'S 550', 'S 550', NULL, '5.5L V8', 'Automatic', 'White', 37.9577, -121.2908,
           ${now - 21000}, ${now - 21000}, ${now}),
          ('2C3LA63H48H200022', 'row52', '101', 'Pick-n-Pull Stockton', 'Stockton', 'California', 'CA',
           2008, 'Chrysler', '300 C', '300 C', NULL, '5.7L V8', 'Automatic', 'Black', 37.9577, -121.2908,
           ${now - 22000}, ${now - 22000}, ${now}),
          ('1C3CCBAB0CN200023', 'row52', '101', 'Pick-n-Pull Stockton', 'Stockton', 'California', 'CA',
           2012, 'Chrysler', '200', '200', 'Touring', '2.4L I4', 'Automatic', 'Silver', 37.9577, -121.2908,
           ${now - 23000}, ${now - 23000}, ${now}),
          ('1C3CCBAB0DN200024', 'row52', '101', 'Pick-n-Pull Stockton', 'Stockton', 'California', 'CA',
           2013, 'Chrysler', '200', '200', '4dr Sdn LX', '2.4L I4', 'Automatic', 'White', 37.9577, -121.2908,
           ${now - 24000}, ${now - 24000}, ${now}),
          ('WAUZZZ8E05A200025', 'row52', '101', 'Pick-n-Pull Stockton', 'Stockton', 'California', 'CA',
           2005, 'Audi', 'A4', 'A4', 'Quattro', '1.8L I4', 'Manual', 'Blue', 37.9577, -121.2908,
           ${now - 25000}, ${now - 25000}, ${now}),
          ('1FA6P8CF0A4200026', 'row52', '101', 'Pick-n-Pull Stockton', 'Stockton', 'California', 'CA',
           2015, 'Ford', 'Mustang', 'MUSTANG', 'Base', '5.0L V8', 'Manual', 'Red', 37.9577, -121.2908,
           ${now - 26000}, ${now - 26000}, ${now}),
          ('1GCEC14H0SZ200027', 'row52', '101', 'Pick-n-Pull Stockton', 'Stockton', 'California', 'CA',
           1995, 'Chevrolet', 'C/K 1500', 'C/K 1500', 'Base', '4.3L V6', 'Automatic', 'Red', 37.9577, -121.2908,
           ${now - 27000}, ${now - 27000}, ${now}),
          ('1GCDC14N0LZ200028', 'row52', '101', 'Pick-n-Pull Stockton', 'Stockton', 'California', 'CA',
           1990, 'Chevrolet', 'C1500', 'C1500', '454 SS', '7.4L V8', 'Automatic', 'Black', 37.9577, -121.2908,
           ${now - 28000}, ${now - 28000}, ${now}),
          ('WBAVB33506K200029', 'row52', '101', 'Pick-n-Pull Stockton', 'Stockton', 'California', 'CA',
           2008, 'BMW', '3-Series', '3 SERIES', '328 xi', '3.0L I6', 'Automatic', 'Silver', 37.9577, -121.2908,
           ${now - 29000}, ${now - 29000}, ${now}),
          ('SALME15499A200030', 'wrenchapart', 'belton', 'Wrench-A-Part Belton', 'Belton', 'Texas', 'TX',
           2009, 'Land Rover', 'Range Rover', 'RANGE ROVER', 'HSE', '4.4L V8', 'Automatic', 'Black', 31.056, -97.4645,
           ${now - 30000}, ${now - 30000}, ${now}),
          ('1B3LC56K58N200031', 'wrenchapart', 'belton', 'Wrench-A-Part Belton', 'Belton', 'Texas', 'TX',
           2008, 'Dodge', 'Avenger', 'AVENGER', 'SXT', '2.4L I4', 'Automatic', 'Silver', 31.056, -97.4645,
           ${now - 31000}, ${now - 31000}, ${now}),
          ('4T1CE38P64U200032', 'wrenchapart', 'belton', 'Wrench-A-Part Belton', 'Belton', 'Texas', 'TX',
           2004, 'Toyota', 'Solara', 'SOLARA', 'SLE', '3.3L V6', 'Automatic', 'White', 31.056, -97.4645,
           ${now - 32000}, ${now - 32000}, ${now}),
          ('1FTSS34L08D200033', 'wrenchapart', 'belton', 'Wrench-A-Part Belton', 'Belton', 'Texas', 'TX',
           2008, 'Ford', 'E-350', 'E-350', 'Super Duty', '5.4L V8', 'Automatic', 'White', 31.056, -97.4645,
           ${now - 33000}, ${now - 33000}, ${now}),
          ('WDDNG56X07A200034', 'wrenchapart', 'belton', 'Wrench-A-Part Belton', 'Belton', 'Texas', 'TX',
           2007, 'Mercedes-Benz', 'S 350', 'S 350', NULL, '3.5L V6', 'Automatic', 'Silver', 31.056, -97.4645,
           ${now - 34000}, ${now - 34000}, ${now}),
          ('1FTFW1ET4DF200035', 'wrenchapart', 'belton', 'Wrench-A-Part Belton', 'Belton', 'Texas', 'TX',
           2013, 'Ford', 'F-150', 'F-150', 'XLT', '3.5L V6', 'Automatic', 'White', 31.056, -97.4645,
           ${now - 35000}, ${now - 35000}, ${now}),
          ('1GCDC14K0RZ200036', 'wrenchapart', 'belton', 'Wrench-A-Part Belton', 'Belton', 'Texas', 'TX',
           1994, 'Chevrolet', 'C-1500', 'C-1500', 'Cheyenne', '5.7L V8', 'Automatic', 'Blue', 31.056, -97.4645,
           ${now - 36000}, ${now - 36000}, ${now}),
          ('1GCHG35R021200037', 'wrenchapart', 'belton', 'Wrench-A-Part Belton', 'Belton', 'Texas', 'TX',
           2002, 'Chevrolet', 'G-3500', 'G-3500', NULL, '5.7L V8', 'Automatic', 'White', 31.056, -97.4645,
           ${now - 37000}, ${now - 37000}, ${now}),
          ('1GCGC34K0TZ200038', 'wrenchapart', 'belton', 'Wrench-A-Part Belton', 'Belton', 'Texas', 'TX',
           1996, 'Chevrolet', 'C-3500', 'C-3500', 'Cheyenne', '5.7L V8', 'Automatic', 'Blue', 31.056, -97.4645,
           ${now - 38000}, ${now - 38000}, ${now}),
          ('1GCGC24K0SZ200039', 'wrenchapart', 'belton', 'Wrench-A-Part Belton', 'Belton', 'Texas', 'TX',
           1995, 'Chevrolet', 'C-2500', 'C-2500', 'Silverado', '5.7L V8', 'Automatic', 'Red', 31.056, -97.4645,
           ${now - 39000}, ${now - 39000}, ${now})`;

      const queryYardFeed = (slug: string, q: string) =>
        Effect.gen(function* () {
          const response = yield* readPublicYardFeed(slug, new URLSearchParams({ q }));

          const web = HttpServerResponse.toWeb(response);
          expect(web.status).toBe(200);
          const json: unknown = yield* Effect.promise(() => web.json());

          return Schema.decodeUnknownSync(PublicYardFeed)(json);
        });

      const queryFeed = (q: string) => queryYardFeed("pick-n-pull-stockton", q);

      const status = (slug: string) =>
        Effect.map(
          readPublicYardFeed(slug, new URLSearchParams()),
          (response) => HttpServerResponse.toWeb(response).status,
        );

      // An owner-hidden source has no feed, and other yards keep theirs.
      yield* hideSources(["row52"]);
      expect(yield* status("pick-n-pull-stockton")).toBe(404);
      expect(yield* status("wrench-a-part-belton")).toBe(200);

      // A stale yard has none either.
      yield* hideSources([]);
      const clock = yield* Clock.currentTimeMillis;
      yield* publishEverySource(clock);
      yield* sql`INSERT INTO search.yard_point(source, location_code, service, lat, lng, vehicles)
        VALUES ('wrenchapart', 'belton', 'self_service', 31.056, -97.4645, 1)
        ON CONFLICT (source, location_code, service, lat, lng) DO NOTHING`;
      yield* sql`UPDATE inventory.yard SET updated_at = ${clock - 60 * 86_400_000} WHERE code = 'belton'`;
      expect(yield* status("wrench-a-part-belton")).toBe(404);
      expect(yield* status("pick-n-pull-stockton")).toBe(200);
      yield* sql`UPDATE inventory.yard SET updated_at = ${clock} WHERE code = 'belton'`;

      const isJoined = yield* queryFeed("is300");
      const isSpaced = yield* queryFeed("is 300");
      expect(isJoined.meta.matchedCount).toBe(2);
      expect(isJoined.vehicles.map((v) => v.vin).sort()).toEqual([
        "JT8BD68S010200001",
        "JT8BD68S030200002",
      ]);
      expect(isSpaced.vehicles.map((v) => v.vin).sort()).toEqual(
        isJoined.vehicles.map((v) => v.vin).sort(),
      );

      // Exact parity for BMW 328i / 328 i: excludes plain BMW 328 (3.0L I6, Ivory) and BMW 328 IS.
      for (const [joined, spaced] of [
        ["328i", "328 i"],
        ["bmw 328i", "bmw 328 i"],
      ] as const) {
        const a = yield* queryFeed(joined);
        const b = yield* queryFeed(spaced);
        expect(a.vehicles.map((v) => v.vin)).toEqual(["WBAPH5C59BA200003"]);
        expect(b.vehicles.map((v) => v.vin)).toEqual(["WBAPH5C59BA200003"]);
      }

      // Exact parity for CR-V: excludes Violet CR-Z.
      const crvJoined = yield* queryFeed("crv");
      const crvSpaced = yield* queryFeed("cr v");
      expect(crvJoined.vehicles.map((v) => v.vin)).toEqual(["JHMRE4H52AC200010"]);
      expect(crvSpaced.vehicles.map((v) => v.vin)).toEqual(["JHMRE4H52AC200010"]);

      // Exact parity for Chrysler 300C: matches 300C, 300 C | 300 C, and 300 trim C; excludes
      // plain 300 (Black/Champagne/Maroon) and Mercedes C 300 / C-Class rows.
      for (const [joined, spaced] of [
        ["300c", "300 c"],
        ["chrysler 300c", "chrysler 300 c"],
      ] as const) {
        const a = yield* queryFeed(joined);
        const b = yield* queryFeed(spaced);
        expect(a.vehicles.map((v) => v.vin).sort()).toEqual([
          "2C3CCABG0BH200015",
          "2C3LA63H47H200012",
          "2C3LA63H48H200022",
        ]);
        expect(b.vehicles.map((v) => v.vin).sort()).toEqual([
          "2C3CCABG0BH200015",
          "2C3LA63H47H200012",
          "2C3LA63H48H200022",
        ]);
      }

      // Per-field dl guard rejects Mercedes E 300, S 500, and S 550 in both joined and spaced forms.
      for (const q of ["300e", "300 e", "500s", "500 s", "550s", "550 s"]) {
        const res = yield* queryFeed(q);
        expect([q, res.vehicles.map((v) => v.vin)]).toEqual([q, []]);
      }

      // VIN ILIKE drop for all alphanumeric code units: g35 == g 35 (excluding G-3500 with
      // VIN 1GCHG35R021200007) and a4 == a 4 (excluding Mustang with A4 inside its VIN).
      const g35Joined = yield* queryFeed("g35");
      const g35Spaced = yield* queryFeed("g 35");
      expect(g35Joined.vehicles.map((v) => v.vin)).toEqual(["JNKCV51E06M200006"]);
      expect(g35Spaced.vehicles.map((v) => v.vin)).toEqual(["JNKCV51E06M200006"]);

      const a4Joined = yield* queryFeed("a4");
      const a4Spaced = yield* queryFeed("a 4");
      expect(a4Joined.vehicles.map((v) => v.vin)).toEqual(["WAUZZZ8E05A200025"]);
      expect(a4Spaced.vehicles.map((v) => v.vin)).toEqual(["WAUZZZ8E05A200025"]);

      // Multi-word trim and trim-only spaced dl code matches via per-field dl check.
      const lx200 = yield* queryFeed("chrysler 200 lx");
      expect(lx200.vehicles.map((v) => v.vin)).toEqual(["1C3CCBAB0DN200024"]);

      for (const q of ["454 ss", "454ss"]) {
        expect((yield* queryFeed(q)).vehicles.map((v) => v.vin)).toEqual(["1GCDC14N0LZ200028"]);
      }

      for (const q of ["bmw 328 xi", "bmw 328xi"]) {
        expect((yield* queryFeed(q)).vehicles.map((v) => v.vin)).toEqual(["WBAVB33506K200029"]);
      }

      // Non-VIN ILIKE restoration for code queries containing Postgres lexeme punctuation (. or /):
      // engine displacements (5.7L V8, 5.0l v8, 3.0L V6, 3.0l i6) and slash models (C/K 1500).
      expect((yield* queryFeed("5.7L V8")).vehicles.map((v) => v.vin).sort()).toEqual([
        "1GCHG35R021200007",
        "2C3CCABG0BH200015",
        "2C3LA63H47H200012",
        "2C3LA63H48H200022",
      ]);
      expect((yield* queryFeed("5.0l v8")).vehicles.map((v) => v.vin).sort()).toEqual([
        "1FA6P8CF0A4200026",
        "WDBNG75J05A200020",
      ]);
      expect((yield* queryFeed("3.0L V6")).vehicles.map((v) => v.vin)).toEqual([
        "WDDGF54X09R200016",
      ]);
      expect((yield* queryFeed("3.0l i6")).vehicles.map((v) => v.vin).sort()).toEqual([
        "JT8BD68S010200001",
        "JT8BD68S030200002",
        "WBAPH5C59BA200003",
        "WBAPH5C59BA200008",
        "WBAVB33506K200029",
      ]);
      expect((yield* queryFeed("C/K 1500")).vehicles.map((v) => v.vin)).toEqual([
        "1GCEC14H0SZ200027",
      ]);
      expect((yield* queryFeed("chevrolet c/k 1500")).vehicles.map((v) => v.vin)).toEqual([
        "1GCEC14H0SZ200027",
      ]);

      // Zero-exact-hit fallback restores partial yard-feed queries.
      expect((yield* queryFeed("chrysler 300 t")).vehicles.map((v) => v.vin)).toEqual([
        "2C3CCABG0BH200014",
      ]);
      expect((yield* queryFeed("chrysler 300 to")).vehicles.map((v) => v.vin)).toEqual([
        "2C3CCABG0BH200014",
      ]);
      expect((yield* queryFeed("chrysler 200 t")).vehicles.map((v) => v.vin)).toEqual([
        "1C3CCBAB0CN200023",
      ]);
      expect((yield* queryFeed("328 ba")).vehicles.map((v) => v.vin)).toEqual([
        "WBAPH5C59BA200008",
      ]);

      // Non-typo zero-hit fallback: decoy models never match via single-char typo deletions,
      // partial hyphenated codes (F-1, F-15) resolve to F-150, and g 35 / g35 plus 3-digit codes
      // (g 350, c 350, c 250) exclude 4-digit Chevrolet G-3500, C-3500, and C-2500 rows
      // symmetrically with joined forms.
      for (const q of [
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
        const res = yield* queryYardFeed("wrench-a-part-belton", q);
        expect([q, res.meta.matchedCount, res.vehicles.map((v) => v.vin)]).toEqual([q, 0, []]);
      }

      for (const [q, expectedVin] of [
        ["F-1", "1FTFW1ET4DF200035"],
        ["F-15", "1FTFW1ET4DF200035"],
      ] as const) {
        const res = yield* queryYardFeed("wrench-a-part-belton", q);
        expect([q, res.meta.matchedCount, res.vehicles.map((v) => v.vin)]).toEqual([
          q,
          1,
          [expectedVin],
        ]);
      }
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);
