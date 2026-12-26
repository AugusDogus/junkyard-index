import { PgliteClient } from "@effect/sql-pglite";
import { expect, test } from "bun:test";
import { IngestionSource } from "@junkyard-index/inventory/source";
import { createYardPoints } from "@junkyard-index/search/yard-point";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { createCrawlerPublication } from "./migrations/crawler-publication.ts";
import { createInventory } from "./migrations/inventory.ts";
import { addPublicationClock } from "./migrations/publication-clock.ts";
import { createSearchVisibility } from "./migrations/search-visibility.ts";
import { createSearch } from "./migrations/search.ts";
import { createSourceCensus } from "./migrations/source-census.ts";
import {
  hiddenSourcesAt,
  readSearchVisibility,
  readSourcePublicationFacts,
} from "./search-visibility.ts";

const now = 1_790_000_000_000;

const capture = {
  capturedAt: now,
  ownerHidden: ["pyp"] as const,
  publications: IngestionSource.literals.map((source) => ({
    source,
    publishedAt: source === "allied" ? now - 31 * 86_400_000 : now,
  })),
};

test("accepted parallel publications restore stale sources and preserve owner hides", async () => {
  expect(await Effect.runPromise(hiddenSourcesAt(now, capture, []))).toEqual(
    expect.arrayContaining(["pyp", "allied"]),
  );
  expect(
    await Effect.runPromise(
      hiddenSourcesAt(now, capture, [
        { source: "allied", publishedAt: now },
        { source: "pyp", publishedAt: now },
      ]),
    ),
  ).toEqual(["pyp"]);
});

test("owner hides survive two days of parallel publications and a service outage", async () => {
  const later = now + 2 * 86_400_000;
  const refreshed = IngestionSource.literals.map((source) => ({ source, publishedAt: later }));
  expect(await Effect.runPromise(hiddenSourcesAt(later, capture, refreshed))).toEqual(["pyp"]);
  expect(await Effect.runPromise(hiddenSourcesAt(later, capture, []))).toEqual(["pyp"]);
  expect(await Effect.runPromise(Effect.isFailure(hiddenSourcesAt(now - 1, capture, [])))).toBe(
    true,
  );
});

test("each source reports its newest publication, on the census clock when it has one", async () => {
  const facts = await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* createInventory;
      yield* createCrawlerPublication;
      yield* addPublicationClock;
      yield* createSourceCensus;
      yield* createSearchVisibility;
      yield* sql`INSERT INTO inventory.search_visibility VALUES(true,1,'[]','[{"source":"pyp","publishedAt":1}]')`;

      yield* sql`INSERT INTO inventory.yard(source,code,name,city,state,postal_code,lat,lng,updated_at)
        SELECT source,code,'Yard','Dayton','OH','45402',39.7,-84.2,1 FROM (VALUES
          ('pyp','fresh'),('pyp','lagging'),('row52','only'),('allied','unfinished')) y(source,code)`;

      const older = "a".repeat(64);
      const newer = "b".repeat(64);
      yield* sql`INSERT INTO inventory.source_census VALUES
        ('pyp','2026-12-01','old',${older},'{"ordinaryClock":{"publishedAt":1500}}','{}'),
        ('pyp','2026-12-02','new',${newer},'{"ordinaryClock":{"publishedAt":2500}}','{}')`;

      yield* sql`INSERT INTO inventory.crawl_publication(source,yard,day,started_at,digest,accepted,observed,committed_at) VALUES
        ('pyp','fresh','2026-12-01',1000,${older},1,1,1600),('pyp','fresh','2026-12-02',2000,${newer},1,1,2600),
        ('pyp','lagging','2026-12-01',1000,${older},1,1,1600),
        ('row52','only','2026-12-01',1000,${older},1,1,1700),('row52','only','2026-12-02',2000,${newer},1,1,NULL),
        ('allied','unfinished','2026-12-02',2000,${newer},1,1,NULL)`;

      return yield* readSourcePublicationFacts(10_000);
    }).pipe(Effect.provide(PgliteClient.layer())),
  );

  expect(facts.publications).toEqual([
    { source: "pyp", publishedAt: 2500 },
    { source: "row52", publishedAt: 1700 },
  ]);

  expect(facts.acceptedAt).toBe(2500);
});

test("readSearchVisibility returns only >3d live yards from search.yard_point and matches full visibility", async () => {
  const dec26 = Date.UTC(2026, 11, 26, 20, 35, 0);
  const ddautoAt = Date.UTC(2026, 11, 14, 5, 1, 0);
  const alsautoAt = Date.UTC(2026, 11, 12, 7, 3, 59);
  const norbsAt = Date.UTC(2026, 11, 13, 12, 13, 17);
  const clearsalvageAt = Date.UTC(2026, 11, 4, 7, 12, 26);
  const michigantruckAt = Date.UTC(2026, 10, 23, 7, 2, 7);
  const upullrpartsAt = Date.UTC(2026, 11, 22, 7, 20, 56);

  const overrides = new Map<string, number>([
    ["ddauto", ddautoAt],
    ["alsauto", alsautoAt],
    ["clearsalvage", clearsalvageAt],
    ["michigantruck", michigantruckAt],
    ["upullrparts", upullrpartsAt],
  ]);

  const baselinePublications = IngestionSource.literals.map((source) => ({
    source,
    publishedAt: overrides.get(source) ?? dec26,
  }));

  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* createInventory;
      yield* createSearch;
      yield* createYardPoints;
      yield* createCrawlerPublication;
      yield* addPublicationClock;
      yield* createSourceCensus;
      yield* createSearchVisibility;

      yield* sql`INSERT INTO inventory.search_visibility VALUES(true, ${dec26}, '["michigantruck"]', ${JSON.stringify(baselinePublications)}::jsonb)`;

      yield* sql`INSERT INTO inventory.yard(source,code,name,city,state,lat,lng,updated_at) VALUES
        ('michigantruck','westland','Michigan Truck Parts','Westland','MI',42.3,-83.4,${michigantruckAt}),
        ('clearsalvage','dubois','Clear Salvage','DuBois','PA',41.1,-78.7,${clearsalvageAt}),
        ('alsauto','franklin','Als Auto','Franklin','WI',42.9,-88.0,${alsautoAt}),
        ('urgiis','norbs','Norbs Auto','Denmark','WI',44.3,-87.8,${norbsAt}),
        ('urgiis','fresh','Fresh URG','Madison','WI',43.1,-89.4,${dec26}),
        ('urgiis','departed','Departed URG','Green Bay','WI',44.5,-88.0,${Date.UTC(2026, 9, 1)}),
        ('ddauto','logan','DD Auto','Logan','UT',41.7,-111.8,${ddautoAt}),
        ('upullrparts','UPRRP-1','U Pull R Parts','Rosemount','MN',44.7,-93.1,${upullrpartsAt})`;

      yield* sql`INSERT INTO inventory.vehicle(vin,source,location_code,location_name,location_city,state,state_abbr,year,make,model,lat,lng,first_seen_at,last_seen_at) VALUES
        ('1TEST000000000001','michigantruck','westland','Michigan Truck Parts','Westland','Michigan','MI',2010,'Ford','F-150',42.3,-83.4,${michigantruckAt},${michigantruckAt}),
        ('1TEST000000000002','clearsalvage','dubois','Clear Salvage','DuBois','Pennsylvania','PA',2010,'Ford','F-150',41.1,-78.7,${clearsalvageAt},${clearsalvageAt}),
        ('1TEST000000000003','alsauto','franklin','Als Auto','Franklin','Wisconsin','WI',2010,'Ford','F-150',42.9,-88.0,${alsautoAt},${alsautoAt}),
        ('1TEST000000000004','urgiis','norbs','Norbs Auto','Denmark','Wisconsin','WI',2010,'Ford','F-150',44.3,-87.8,${norbsAt},${norbsAt}),
        ('1TEST000000000005','urgiis','fresh','Fresh URG','Madison','Wisconsin','WI',2010,'Ford','F-150',43.1,-89.4,${dec26},${dec26}),
        ('1TEST000000000006','ddauto','logan','DD Auto','Logan','Utah','UT',2010,'Ford','F-150',41.7,-111.8,${ddautoAt},${ddautoAt}),
        ('1TEST000000000007','upullrparts','UPRRP-1','U Pull R Parts','Rosemount','Minnesota','MN',2010,'Ford','F-150',44.7,-93.1,${upullrpartsAt},${upullrpartsAt})`;

      // Live yard presence for per-search reads comes from search.yard_point (not inventory.vehicle).
      // Omit urgiis/departed (0 vehicles) to verify departed yards are ignored.
      yield* sql`INSERT INTO search.yard_point(source,location_code,service,lat,lng,vehicles) VALUES
        ('michigantruck','westland','full_service',42.3,-83.4,1),
        ('clearsalvage','dubois','both',41.1,-78.7,1),
        ('alsauto','franklin','full_service',42.9,-88.0,1),
        ('urgiis','norbs','full_service',44.3,-87.8,1),
        ('urgiis','fresh','full_service',43.1,-89.4,1),
        ('ddauto','logan','self_service',41.7,-111.8,1),
        ('upullrparts','UPRRP-1','self_service',44.7,-93.1,1),
        ('urgiis','departed','full_service',44.5,-88.0,0)`;

      const onSwitch = yield* readSearchVisibility(dec26);
      const fullOnSwitch = yield* readSourcePublicationFacts(dec26);

      // Move urgiis/norbs past 30 days while keeping urgiis/fresh current.
      const thirtyOneDaysOld = dec26 - 31 * 86_400_000;
      yield* sql`UPDATE inventory.yard SET updated_at = ${thirtyOneDaysOld} WHERE source = 'urgiis' AND code = 'norbs'`;

      const afterNorbsExpires = yield* readSearchVisibility(dec26);
      const fullAfterNorbsExpires = yield* readSourcePublicationFacts(dec26);

      return { onSwitch, fullOnSwitch, afterNorbsExpires, fullAfterNorbsExpires };
    }).pipe(Effect.provide(PgliteClient.layer())),
  );

  expect(result.onSwitch.hiddenSources).toEqual(["ddauto", "michigantruck", "clearsalvage"]);
  expect(result.onSwitch.hiddenYards).toEqual([]);
  expect(result.onSwitch.isYardHidden("alsauto", "franklin")).toBe(false);
  expect(result.onSwitch.isYardHidden("urgiis", "norbs")).toBe(false);
  expect(result.onSwitch.isYardHidden("upullrparts", "UPRRP-1")).toBe(false);

  // Per-search query returns only >3d live yards (omitting fresh urgiis/fresh and departed urgiis/departed).
  expect(result.onSwitch.yardConfirmedAt.has("urgiis:fresh")).toBe(false);
  expect(result.onSwitch.yardConfirmedAt.has("urgiis:departed")).toBe(false);
  expect(result.onSwitch.yardConfirmedAt.get("urgiis:norbs")).toBe(norbsAt);
  expect(result.onSwitch.yardConfirmedAt.get("alsauto:franklin")).toBe(alsautoAt);
  expect(result.onSwitch.yardConfirmedAt.get("upullrparts:UPRRP-1")).toBe(upullrpartsAt);

  // Decisions match the full directory/page-builder query identically.
  expect(result.onSwitch.hiddenYards).toEqual(result.fullOnSwitch.hiddenYards);
  expect(new Set<string>(result.onSwitch.hiddenSources)).toEqual(
    new Set(result.fullOnSwitch.hidden),
  );

  expect(result.afterNorbsExpires.hiddenSources).toEqual([
    "ddauto",
    "michigantruck",
    "clearsalvage",
  ]);
  expect(result.afterNorbsExpires.hiddenYards).toEqual([{ source: "urgiis", code: "norbs" }]);
  expect(result.afterNorbsExpires.isYardHidden("urgiis", "norbs")).toBe(true);
  expect(result.afterNorbsExpires.isYardHidden("urgiis", "fresh")).toBe(false);
  expect(result.afterNorbsExpires.hiddenYards).toEqual(result.fullAfterNorbsExpires.hiddenYards);
  expect(new Set<string>(result.afterNorbsExpires.hiddenSources)).toEqual(
    new Set(result.fullAfterNorbsExpires.hidden),
  );
});
