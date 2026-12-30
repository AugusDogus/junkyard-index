import { PgliteClient } from "@effect/sql-pglite";
import { SearchCard } from "@junkyard-index/inventory/search-card";
import { VehicleKey } from "@junkyard-index/inventory/vehicle-key";
import { YardPage } from "@junkyard-index/inventory/yard-page";
import { renderYardView } from "@junkyard-index/marketing/yard-view";
import { AlertRequest, matchAlertInSnapshot } from "@junkyard-index/search/alert-match";
import { searchDashboard } from "@junkyard-index/search/dashboard";
import { createYardPoints } from "@junkyard-index/search/yard-point";
import { expect, test } from "bun:test";
import { Effect, Match, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { renderInbox, type RenderAlert } from "./alert-inbox/render.ts";
import { listBountyBoard, mutateBounty, type ZipGeoLookup } from "./bounties/store.ts";
import { executeMcpTool } from "./mcp/tools.ts";
import { createAuth } from "./migrations/auth.ts";
import { createBountyBoard } from "./migrations/bounty-board.ts";
import { addOfferDeliveryMethod } from "./migrations/bounty-offer-delivery-method.ts";
import { createCrawlerPublication } from "./migrations/crawler-publication.ts";
import { verifyFromYardPoints } from "./migrations/verify-from-yard-points.ts";
import { createDefaultCountReceipt } from "./migrations/default-count-receipt.ts";
import {
  addLegacyInventoryPaths,
  createDirectorySitemaps,
} from "./migrations/directory-sitemap.ts";
import { createInventory } from "./migrations/inventory.ts";
import { createNativeYardDirectory } from "./migrations/native-yard-directory.ts";
import { addPublicationClock } from "./migrations/publication-clock.ts";
import { indexSearchFilters } from "./migrations/search-filters.ts";
import { indexSearchGeoPoint } from "./migrations/search-geo-point.ts";
import { addVehicleSpecFilters } from "./migrations/search-vehicle-specs.ts";
import { addYardLastSeenAt } from "./migrations/yard-last-seen-at.ts";
import { createSearchVisibility } from "./migrations/search-visibility.ts";
import { createSearch } from "./migrations/search.ts";
import { createSourceCensus } from "./migrations/source-census.ts";
import { createYardPageContexts } from "./migrations/yard-page-context.ts";
import { readPublicYardFeed } from "./public-yard-feed/response.ts";
import { indexRecord } from "./search/index-record.ts";
import { readBodyTypes, withStandIns } from "./stand-ins.ts";

const SYNTHETIC_KEY =
  VehicleKey.format({
    source: "upullitne",
    yard: "omaha",
    yardId: "000000026776",
    gen: 1,
  }) ?? "";

const NOW_MS = Date.now() - 60_000;
const STALE_MS = NOW_MS - 5 * 86_400_000;

const stubZip: ZipGeoLookup = () =>
  Effect.succeed({ city: "Omaha", stateAbbr: "NE", lat: 41.2565, lng: -95.9345 });

const syntheticVehicle = {
  vin: SYNTHETIC_KEY,
  source: "upullitne" as const,
  year: 2003,
  make: "Ford",
  model: "Explorer",
  source_make: "FORD",
  source_model: "EXPLORER",
  color: "Blue",
  stock_number: "000000026776",
  image_url: null,
  available_date: "2026-12-20",
  location_code: "omaha",
  location_name: "U-Pull-It Omaha",
  location_city: "Omaha",
  state: "Nebraska",
  state_abbr: "NE",
  lat: 41.2565,
  lng: -95.9345,
  section: "SUV",
  row: "14",
  space: "3",
  details_url: null,
  parts_url: null,
  prices_url: null,
  engine: "4.0L V6",
  trim: "XLT",
  transmission: "Automatic",
  first_seen_at: STALE_MS,
  last_seen_at: STALE_MS,
  first_sighting: "arrival" as const,
  missing_since_at: null,
  missing_run_count: 0,
  observed_arrival_at: STALE_MS,
};

const syntheticYard = {
  source: "upullitne" as const,
  code: "omaha",
  name: "U-Pull-It Omaha",
  city: "Omaha",
  operator: "U-Pull-It",
};

test("non-leakage boundary keeps ~nv1: out of index fields, stand-ins, yard HTML, feeds, MCP, alerts, and bounties", async () => {
  expect(SYNTHETIC_KEY).toBe("~nv1:upullitne:omaha:000000026776:g1");

  const indexed = indexRecord(syntheticVehicle, syntheticYard);

  expect(indexed.vin).toBe(SYNTHETIC_KEY);
  expect(indexed.card.objectID).toBe(SYNTHETIC_KEY);
  expect(indexed.card.vin).toBe("");
  expect(indexed.search_vin).toBe("");
  expect(indexed.vin_tokens).toEqual([]);
  expect(indexed.search_tokens.some((token) => token.includes("~nv1"))).toBe(false);
  expect(indexed.words).not.toContain("~nv1");

  await Effect.runPromise(
    Effect.gen(function* () {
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
      yield* createAuth;
      yield* createBountyBoard;
      yield* addOfferDeliveryMethod;

      const sha = "a".repeat(64);

      yield* sql`INSERT INTO inventory.search_visibility(singleton, captured_at, owner_hidden, publications)
        VALUES (true, ${NOW_MS}, '[]'::jsonb, ${JSON.stringify([{ source: "upullitne", publishedAt: NOW_MS }])}::jsonb)`;

      yield* sql`INSERT INTO inventory.yard_page_publication(singleton, context_sha256, facts_sha256, captured_at, pages, taxonomy)
        VALUES (true, ${sha}, ${sha}, ${NOW_MS}, 1, '[{"name":"Ford","slug":"ford","key":"FORD","models":[]}]'::jsonb)`;

      yield* sql`INSERT INTO inventory.native_yard_directory(singleton, inputs, committed_at, taxonomy, catalog)
        VALUES (true, '[]'::jsonb, ${NOW_MS}, '[]'::jsonb, '{"hubs":[],"makes":[],"chains":[],"legacyPypPaths":[]}'::jsonb)`;

      yield* sql`INSERT INTO inventory.yard(source, code, name, city, state, lat, lng, updated_at)
        VALUES ('upullitne', 'omaha', 'U-Pull-It Omaha', 'Omaha', 'NE', 41.2565, -95.9345, ${NOW_MS})`;

      const yardContext = {
        yard: {
          source: "upullitne" as const,
          code: "omaha",
          name: "U-Pull-It Omaha",
          city: "Omaha",
          state: "NE",
          operator: "U-Pull-It",
          lat: 41.2565,
          lng: -95.9345,
          address: "123 Yard Rd",
          postalCode: "68102",
          phone: "(402) 555-0100",
          website: { kind: "yard" as const, href: "https://upullitne.com" },
          mapsUrl: "https://maps.google.com/?q=41.2565,-95.9345",
          appleMapsUrl: "https://maps.apple.com/?ll=41.2565,-95.9345",
          service: "Self-service",
          headline: "U-Pull-It Omaha",
          count: 1,
          check: { at: NOW_MS, lastArrivalAt: NOW_MS },
          publishedAt: NOW_MS,
          departedAt: null,
          path: {
            slug: "u-pull-it-omaha",
            href: "/junkyards/nebraska/u-pull-it-omaha",
            region: { name: "Nebraska", slug: "nebraska", abbr: "NE", country: "US" as const },
          },
          dormant: null,
        },
        checkedAt: NOW_MS,
        checkUnknown: false,
        nearby: [],
        chain: null,
      };

      yield* sql`INSERT INTO inventory.native_yard_context(path, source, code, context)
        VALUES ('/junkyards/nebraska/u-pull-it-omaha', 'upullitne', 'omaha', ${JSON.stringify(yardContext)}::jsonb)`;

      yield* sql`INSERT INTO inventory.vehicle(
          vin, source, location_code, location_name, location_city, state, state_abbr,
          year, make, model, source_make, source_model, trim, engine, transmission, color,
          stock_number, section, "row", space, image_url, lat, lng, available_date,
          observed_arrival_at, first_seen_at, last_seen_at
        ) VALUES (
          ${SYNTHETIC_KEY}, 'upullitne', 'omaha', 'U-Pull-It Omaha', 'Omaha', 'Nebraska', 'NE',
          2003, 'Ford', 'Explorer', 'FORD', 'EXPLORER', 'XLT', '4.0L V6', 'Automatic', 'Blue',
          '000000026776', 'SUV', '14', '3', NULL, 41.2565, -95.9345, '2026-12-20',
          ${STALE_MS}, ${STALE_MS}, ${STALE_MS}
        )`;

      yield* sql`INSERT INTO search.vehicle(
          vin, search_vin, source, location_code, service, make, make_aliases, year, color,
          known, arrival_ts, first_seen, alert_eligible, vin_tokens, search_tokens, words, card,
          drivetrain, transmission_kind, engine_specs, trim_lower
        ) VALUES (
          ${indexed.vin}, ${indexed.search_vin}, ${indexed.source}, ${indexed.location_code},
          ${indexed.service}, ${indexed.make}, ${indexed.make_aliases}, ${indexed.year}, ${indexed.color},
          ${indexed.known}, ${indexed.arrival_ts}, ${indexed.first_seen}, ${indexed.alert_eligible},
          ${indexed.vin_tokens}, ${indexed.search_tokens}, to_tsvector('simple', ${indexed.words}),
          ${JSON.stringify(indexed.card)}::jsonb, ${indexed.drivetrain}, ${indexed.transmission_kind},
          ${indexed.engine_specs}, ${indexed.trim_lower}
        )`;

      // 1. Stand-ins: objectID keying without VIN decode falls back to covered.
      const standInPage = yield* withStandIns({ hits: [indexed.card] });
      const standInCard = Schema.decodeUnknownSync(SearchCard)(standInPage.page.hits[0]);

      expect(standInCard.bodyType).toBeNull();
      expect(standInCard.drawing).toBe("covered");

      // 2. Yard listing page HTML: zero ~nv1: leak.
      const yardDoc = YardPage.document(
        yardContext,
        {
          filter: { kind: "yard" },
          path: "/junkyards/nebraska/u-pull-it-omaha",
          yard: "/junkyards/nebraska/u-pull-it-omaha",
          page: 1,
        },
        [{ key: "FORD", slug: "ford", name: "Ford", models: [] }],
        [syntheticVehicle],
        NOW_MS,
        "https://junkyardindex.com",
      );

      if (!yardDoc) throw Error("Expected yard page document.");
      const yardBodies = yield* readBodyTypes(yardDoc.page.vehicles);
      const renderedYard = renderYardView(yardDoc, [], yardBodies);

      expect(renderedYard.html).toContain("000000026776");
      expect(renderedYard.html).not.toContain("~nv1:");

      // 3. Alert matching (freshness via objectID + VIN-pattern exclusion) & email/Discord fallback.
      const alertRequest = yield* Schema.decodeUnknownEffect(AlertRequest)({
        query: "2003 ford explorer",
        filters: {},
        hiddenSources: [],
        lastCheckedAtMs: null,
        checkedThroughMs: NOW_MS,
      });

      const alertResult = yield* matchAlertInSnapshot(alertRequest);
      expect(alertResult.matchedCount).toBe(1);
      expect(alertResult.vehicles[0]?.vin).toBe("");
      expect(alertResult.vehicles[0]?.yardConfirmedAt).toBe(STALE_MS);

      const vinPatternAlert = yield* Schema.decodeUnknownEffect(AlertRequest)({
        query: "",
        filters: { vinPattern: "1****************" },
        hiddenSources: [],
        lastCheckedAtMs: null,
        checkedThroughMs: NOW_MS,
      });

      expect((yield* matchAlertInSnapshot(vinPatternAlert)).matchedCount).toBe(0);

      // Search page freshness also resolves via objectID.
      const searchPage = yield* searchDashboard(new URLSearchParams("q=explorer"), NOW_MS, {
        tier: "full",
        hiddenSources: [],
      });

      expect(searchPage.hits[0]?.["yardConfirmedAt"]).toBe(STALE_MS);

      const renderAlert: RenderAlert = {
        searchId: "s-1",
        searchName: "Explorer Alert",
        searchUrl: "https://junkyardindex.com/search?q=explorer",
        query: "explorer",
        match: { count: 1, previewVehicles: alertResult.vehicles },
      };

      const [email] = renderInbox("email", [{ id: "1", payload: renderAlert }], [], "g-1");
      const [discord] = renderInbox("discord", [{ id: "1", payload: renderAlert }], [], "g-1");

      if (!email || email.channel !== "email" || !discord || discord.channel !== "discord")
        throw Error("Expected both email and Discord inbox renders.");

      expect(email.message.text).toContain("Stock #000000026776 / Row 14, Space 3");
      expect(email.message.text).not.toContain("~nv1:");
      expect(email.message.html).not.toContain("~nv1:");
      expect(JSON.stringify(discord.message)).toContain("Stock #000000026776 / Row 14, Space 3");
      expect(JSON.stringify(discord.message)).not.toContain("~nv1:");

      // 4. Bounties store: matching donors return opaque id, null vin, zero ~nv1:.
      yield* sql`INSERT INTO auth."user"(id, name, email, email_verified, created_at, updated_at)
        VALUES ('buyer-1', 'Rob Buyer', 'rob@example.invalid', true, now(), now())`;

      yield* mutateBounty(
        "buyer-1",
        "Rob Buyer",
        {
          action: "create_bounty",
          partName: "Tailgate handle",
          yearMin: 2002,
          yearMax: 2005,
          make: "Ford",
          model: "Explorer",
          destinationZip: "68102",
          deliveryPreference: "ship_to_me",
          bountyCents: 10_000,
          shippingCents: 2_500,
        },
        stubZip,
      );

      const board = yield* listBountyBoard({ status: "open" }, null);
      const donor = board.bounties[0]?.matchingDonors[0];

      expect(donor?.vin).toBeNull();
      expect(donor?.id).toBeTruthy();
      expect(JSON.stringify(board)).not.toContain("~nv1:");

      // 5. Public yard feed JSON: vin is null, ~nv1 query returns 0, zero ~nv1: in response.
      const feedResponse = yield* readPublicYardFeed("u-pull-it-omaha", new URLSearchParams());

      const readBodyText = (response: typeof feedResponse) =>
        Match.value(response.body).pipe(
          Match.tag("Uint8Array", ({ body }) => new TextDecoder().decode(body)),
          Match.orElse(() => ""),
        );

      const feedText = readBodyText(feedResponse);

      expect(feedText).toContain('"vin":null');
      expect(feedText).not.toContain("~nv1:");

      const probeResponse = yield* readPublicYardFeed(
        "u-pull-it-omaha",
        new URLSearchParams("q=~nv1"),
      );

      const probeText = readBodyText(probeResponse);

      expect(probeText).toContain('"matchedCount":0');
      expect(probeText).not.toContain("~nv1:");

      // 6. MCP tools (search_salvage_vehicles + get_yard_inventory): zero ~nv1: in response.
      const mcpSearch = yield* executeMcpTool("search_salvage_vehicles", {
        query: "Explorer",
        yard_type: "all",
      });

      const mcpYard = yield* executeMcpTool("get_yard_inventory", {
        yard: "u-pull-it-omaha",
      });

      expect(JSON.stringify(mcpSearch)).toContain('"vin":null');
      expect(JSON.stringify(mcpSearch)).not.toContain("~nv1:");
      expect(JSON.stringify(mcpYard)).toContain('"vin":null');
      expect(JSON.stringify(mcpYard)).not.toContain("~nv1:");
    }).pipe(Effect.provide(PgliteClient.layer())),
  );
}, 30_000);
