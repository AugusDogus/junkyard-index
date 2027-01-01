import { expect, test } from "bun:test";
import { PgliteClient } from "@effect/sql-pglite";
import { createYardPoints } from "@junkyard-index/search/yard-point";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { createAcceptedCensusBaseline } from "../migrations/accepted-census-baseline.ts";
import { createCrawlerPublication } from "../migrations/crawler-publication.ts";
import { createInventory } from "../migrations/inventory.ts";
import { addPublicationClock } from "../migrations/publication-clock.ts";
import { createSearch } from "../migrations/search.ts";
import { aggregateSourceHealth, providerHealth, readSourceHealth } from "./sources.ts";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const NOW = Date.UTC(2026, 11, 30, 18, 0, 0);
const DIGEST = "a".repeat(64);

const iso = (ms: number) => new Date(ms).toISOString();
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

const setupSourcesSchema = Effect.gen(function* () {
  yield* createInventory;
  yield* createSearch;
  yield* createYardPoints;
  yield* createCrawlerPublication;
  yield* addPublicationClock;
  yield* createAcceptedCensusBaseline;
});

const insertYard = (source: string, code: string, updatedAt = NOW) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO inventory.yard(source, code, name, city, state, updated_at)
      VALUES (${source}, ${code}, ${`${source}:${code}`}, 'Dayton', 'OH', ${updatedAt})`;
  });

const insertPoint = (
  source: string,
  code: string,
  vehicles: number,
  coords: { readonly lat: number; readonly lng: number } = { lat: 39.7, lng: -84.2 },
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO search.yard_point(source, location_code, service, lat, lng, vehicles)
      VALUES (${source}, ${code}, 'full_service', ${coords.lat}, ${coords.lng}, ${vehicles})`;
  });

const insertPublication = (
  source: string,
  yard: string,
  committedAt: number | null,
  startedAt: number,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO inventory.crawl_publication(
        source, yard, day, started_at, digest, accepted, observed, committed_at
      ) VALUES (
        ${source}, ${yard}, ${dayOf(startedAt)}::date, ${startedAt}, ${DIGEST}, 10, 10, ${committedAt}
      )`;
  });

const insertBaseline = (source: string, yard: string, publishedAt: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO inventory.accepted_census_baseline(
        source, yard, run_id, source_run_id, published_at, accepted, sha256
      ) VALUES (
        ${source}, ${yard}, 'run-1', 'source-run-1', ${publishedAt}, 10, ${DIGEST}
      )`;
  });

test("independent-yard sources stay stale when an active yard last published over 14 days ago", async () => {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSourcesSchema;

      const freshAt = NOW - 1 * HOUR_MS;
      const stale15dAt = NOW - 15 * DAY_MS;
      const stale45dAt = NOW - 45 * DAY_MS;

      // urgiis: one fresh live yard and one active live yard last published 15 days ago.
      yield* insertYard("urgiis", "eagle-martinsburg", freshAt);
      yield* insertPoint("urgiis", "eagle-martinsburg", 500);
      yield* insertPublication("urgiis", "eagle-martinsburg", freshAt, freshAt - 60_000);

      yield* insertYard("urgiis", "norbs", stale15dAt);
      yield* insertPoint("urgiis", "norbs", 400);
      yield* insertPublication("urgiis", "norbs", stale15dAt, stale15dAt - 60_000);

      // hollanderstores: one fresh live yard and one active live yard only in baseline 45 days ago.
      yield* insertYard("hollanderstores", "leblancsauto", freshAt);
      yield* insertPoint("hollanderstores", "leblancsauto", 300);
      yield* insertPublication("hollanderstores", "leblancsauto", freshAt, freshAt - 60_000);

      yield* insertYard("hollanderstores", "standardauto", stale45dAt);
      yield* insertPoint("hollanderstores", "standardauto", 120);
      yield* insertBaseline("hollanderstores", "standardauto", stale45dAt);

      const readings = yield* readSourceHealth(NOW);

      return {
        urgiis: providerHealth("urgiis", readings),
        hollander: providerHealth("hollanderstores", readings),
        aggregate: aggregateSourceHealth(readings, new Set()),
      };
    }).pipe(Effect.provide(PgliteClient.layer())),
  );

  expect(result.urgiis).toEqual({
    source: "urgiis",
    name: "Independent URG yards",
    lastPublishedAt: iso(NOW - 15 * DAY_MS),
    fresh: false,
  });

  expect(result.hollander).toEqual({
    source: "hollanderstores",
    name: "Hollander Stores",
    lastPublishedAt: iso(NOW - 45 * DAY_MS),
    fresh: false,
  });

  expect(result.aggregate.stale).toContainEqual({
    source: "urgiis",
    name: "Independent URG yards",
    lastPublishedAt: iso(NOW - 15 * DAY_MS),
  });

  expect(result.aggregate.stale).toContainEqual({
    source: "hollanderstores",
    name: "Hollander Stores",
    lastPublishedAt: iso(NOW - 45 * DAY_MS),
  });
});

test("retired and 0-car yards do not trigger false stale alerts for independent-yard sources", async () => {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSourcesSchema;

      const fresh1h = NOW - 1 * HOUR_MS;
      const fresh12h = NOW - 12 * HOUR_MS;
      const retired5d = NOW - 5 * DAY_MS;
      const retired60d = NOW - 60 * DAY_MS;
      const retired90d = NOW - 90 * DAY_MS;

      // Active yard 1: fresh 1h ago.
      yield* insertYard("urgiis", "eagle-martinsburg", fresh1h);
      yield* insertPoint("urgiis", "eagle-martinsburg", 500);
      yield* insertPublication("urgiis", "eagle-martinsburg", fresh1h, fresh1h - 60_000);

      // Active yard 2: split across two yard_point rows (0 and 300), fresh 12h ago.
      yield* insertYard("urgiis", "linders", fresh12h);
      yield* insertPoint("urgiis", "linders", 0, { lat: 42.2, lng: -71.7 });
      yield* insertPoint("urgiis", "linders", 300, { lat: 42.3, lng: -71.8 });
      yield* insertPublication("urgiis", "linders", fresh12h, fresh12h - 60_000);

      // Retired yard 1: 0 vehicles in search.yard_point, last published 5 days ago (within 14d).
      yield* insertYard("urgiis", "retired-recent-zero", retired5d);
      yield* insertPoint("urgiis", "retired-recent-zero", 0);
      yield* insertPublication("urgiis", "retired-recent-zero", retired5d, retired5d - 60_000);

      // Retired yard 2: 0 vehicles in search.yard_point, last published 60 days ago (>14d).
      yield* insertYard("urgiis", "retired-zero", retired60d);
      yield* insertPoint("urgiis", "retired-zero", 0);
      yield* insertPublication("urgiis", "retired-zero", retired60d, retired60d - 60_000);

      // Retired yard 3: absent from search.yard_point, last published 90 days ago.
      yield* insertYard("urgiis", "retired-absent", retired90d);
      yield* insertBaseline("urgiis", "retired-absent", retired90d);
      yield* insertPublication("urgiis", "retired-absent", retired90d, retired90d - 60_000);

      const readings = yield* readSourceHealth(NOW);

      return providerHealth("urgiis", readings);
    }).pipe(Effect.provide(PgliteClient.layer())),
  );

  expect(result).toEqual({
    source: "urgiis",
    name: "Independent URG yards",
    lastPublishedAt: iso(NOW - 12 * HOUR_MS),
    fresh: true,
  });
});

test("an active live yard without an accepted publish keeps an independent-yard source stale", async () => {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSourcesSchema;

      const freshAt = NOW - 1 * HOUR_MS;
      const futureAt = NOW + 1 * HOUR_MS;

      yield* insertYard("urgiis", "eagle-martinsburg", freshAt);
      yield* insertPoint("urgiis", "eagle-martinsburg", 500);
      yield* insertPublication("urgiis", "eagle-martinsburg", freshAt, freshAt - 60_000);

      // Active yard has live cars but only an uncommitted row and a future-dated commit.
      yield* insertYard("urgiis", "unconfirmed", freshAt);
      yield* insertPoint("urgiis", "unconfirmed", 50);
      yield* insertPublication("urgiis", "unconfirmed", null, NOW - 2 * DAY_MS);
      yield* insertPublication("urgiis", "unconfirmed", futureAt, futureAt - 60_000);

      const readings = yield* readSourceHealth(NOW);

      return providerHealth("urgiis", readings);
    }).pipe(Effect.provide(PgliteClient.layer())),
  );

  expect(result).toEqual({
    source: "urgiis",
    name: "Independent URG yards",
    lastPublishedAt: null,
    fresh: false,
  });
});

test("single-yard and non-independent sources stay stale past 14 days with accurate timestamps", async () => {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSourcesSchema;

      const fresh1h = NOW - 1 * HOUR_MS;
      const fresh2h = NOW - 2 * HOUR_MS;
      const fresh35h = NOW - 35 * HOUR_MS;
      const future1h = NOW + 1 * HOUR_MS;
      const stale15d = NOW - 15 * DAY_MS;
      const stale30d = NOW - 30 * DAY_MS;
      const stale60d = NOW - 60 * DAY_MS;

      // Single-yard source stale for 15 days keeps its real lastPublishedAt and stays stale.
      yield* insertYard("northwest", "anchorage", stale15d);
      yield* insertBaseline("northwest", "anchorage", stale30d);
      yield* insertPublication("northwest", "anchorage", stale15d, stale15d - 60_000);

      // Single-yard source with baseline 35h ago and a future commit ignores the future commit.
      yield* insertYard("pratt", "hoxie", fresh35h);
      yield* insertBaseline("pratt", "hoxie", fresh35h);
      yield* insertPublication("pratt", "hoxie", future1h, future1h - 60_000);

      // Single-yard source with uncommitted newer day falls back to the latest committed day.
      yield* insertYard("allied", "spokane", fresh2h);
      yield* insertPublication("allied", "spokane", fresh2h, fresh2h - 2 * DAY_MS);
      yield* insertPublication("allied", "spokane", null, NOW - 10 * 60_000);

      // Single-yard source with no accepted publication stays stale with null timestamp.
      yield* insertYard("calton", "elkridge", NOW);

      // Multi-yard non-independent source stays fresh when one yard is fresh and another is 60d old.
      yield* insertYard("pyp", "fresh-lot", fresh1h);
      yield* insertPublication("pyp", "fresh-lot", fresh1h, fresh1h - 60_000);
      yield* insertYard("pyp", "retired-lot", stale60d);
      yield* insertPublication("pyp", "retired-lot", stale60d, stale60d - 60_000);

      // Multi-yard non-independent source with all yards >14d old reports newest stale timestamp.
      yield* insertYard("row52", "lot-a", stale15d);
      yield* insertPublication("row52", "lot-a", stale15d, stale15d - 60_000);
      yield* insertYard("row52", "lot-b", stale30d);
      yield* insertPublication("row52", "lot-b", stale30d, stale30d - 60_000);

      const readings = yield* readSourceHealth(NOW);

      return {
        northwest: providerHealth("northwest", readings),
        pratt: providerHealth("pratt", readings),
        allied: providerHealth("allied", readings),
        calton: providerHealth("calton", readings),
        pyp: providerHealth("pyp", readings),
        row52: providerHealth("row52", readings),
      };
    }).pipe(Effect.provide(PgliteClient.layer())),
  );

  expect(result.northwest).toEqual({
    source: "northwest",
    name: "Northwest Auto Parts",
    lastPublishedAt: iso(NOW - 15 * DAY_MS),
    fresh: false,
  });

  expect(result.pratt).toEqual({
    source: "pratt",
    name: "Pratt's Auto Salvage",
    lastPublishedAt: iso(NOW - 35 * HOUR_MS),
    fresh: true,
  });

  expect(result.allied).toEqual({
    source: "allied",
    name: "Allied Auto Wrecking",
    lastPublishedAt: iso(NOW - 2 * HOUR_MS),
    fresh: true,
  });

  expect(result.calton).toEqual({
    source: "calton",
    name: "Calton Auto Parts Recyclers",
    lastPublishedAt: null,
    fresh: false,
  });

  expect(result.pyp).toEqual({
    source: "pyp",
    name: "LKQ Pick Your Part",
    lastPublishedAt: iso(NOW - 1 * HOUR_MS),
    fresh: true,
  });

  expect(result.row52).toEqual({
    source: "row52",
    name: "Row52",
    lastPublishedAt: iso(NOW - 15 * DAY_MS),
    fresh: false,
  });
});

test("independent-yard sources fall back to published yards when search.yard_point has no live rows for that source", async () => {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSourcesSchema;

      const fresh35h = NOW - 35 * HOUR_MS;
      const stale15d = NOW - 15 * DAY_MS;

      // Only baseline row, no search.yard_point rows for urgiis (matches minimal status fixtures).
      yield* insertYard("urgiis", "fixture", fresh35h);
      yield* insertBaseline("urgiis", "fixture", fresh35h);

      const beforeStale = providerHealth("urgiis", yield* readSourceHealth(NOW));

      // Adding a second published yard >14d old without search.yard_point rows still marks urgiis stale.
      yield* insertYard("urgiis", "lagging", stale15d);
      yield* insertPublication("urgiis", "lagging", stale15d, stale15d - 60_000);

      const afterStale = providerHealth("urgiis", yield* readSourceHealth(NOW));

      return { beforeStale, afterStale };
    }).pipe(Effect.provide(PgliteClient.layer())),
  );

  expect(result.beforeStale).toEqual({
    source: "urgiis",
    name: "Independent URG yards",
    lastPublishedAt: iso(NOW - 35 * HOUR_MS),
    fresh: true,
  });

  expect(result.afterStale).toEqual({
    source: "urgiis",
    name: "Independent URG yards",
    lastPublishedAt: iso(NOW - 15 * DAY_MS),
    fresh: false,
  });
});

test("YardConnect yards are active status providers while brandywine remains retired", async () => {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSourcesSchema;
      const fresh1h = NOW - 1 * HOUR_MS;
      yield* insertYard("upullitne", "DES MOINES", fresh1h);
      yield* insertPublication("upullitne", "DES MOINES", fresh1h, fresh1h - 60_000);
      yield* insertYard("upickitaz", "FLAGSTAFF", fresh1h);
      yield* insertPublication("upickitaz", "FLAGSTAFF", fresh1h, fresh1h - 60_000);
      yield* insertYard("genesismetalrecycling", "MADISON", fresh1h);
      yield* insertPublication("genesismetalrecycling", "MADISON", fresh1h, fresh1h - 60_000);
      yield* insertYard("wangelinsparts", "DAVENPORT", fresh1h);
      yield* insertPublication("wangelinsparts", "DAVENPORT", fresh1h, fresh1h - 60_000);
      const readings = yield* readSourceHealth(NOW);

      return {
        upickitaz: providerHealth("upickitaz", readings),
        genesismetalrecycling: providerHealth("genesismetalrecycling", readings),
        wangelinsparts: providerHealth("wangelinsparts", readings),
        upullitne: providerHealth("upullitne", readings),
        brandywine: providerHealth("brandywine", readings),
      };
    }).pipe(Effect.provide(PgliteClient.layer())),
  );

  expect(result.genesismetalrecycling).toEqual({
    source: "genesismetalrecycling",
    name: "Genesis Metal Recycling",
    lastPublishedAt: iso(NOW - 1 * HOUR_MS),
    fresh: true,
  });
  expect(result.wangelinsparts).toEqual({
    source: "wangelinsparts",
    name: "Wangelin's Auto",
    lastPublishedAt: iso(NOW - 1 * HOUR_MS),
    fresh: true,
  });
  expect(result.upickitaz).toEqual({
    source: "upickitaz",
    name: "U-Pick-It Arizona",
    lastPublishedAt: iso(NOW - 1 * HOUR_MS),
    fresh: true,
  });
  expect(result.upullitne).toEqual({
    source: "upullitne",
    name: "U Pull-It Nebraska",
    lastPublishedAt: iso(NOW - 1 * HOUR_MS),
    fresh: true,
  });

  expect(result.brandywine).toEqual({
    source: "brandywine",
    name: "Brandywine U-Pull-It",
    fresh: false,
    retired: true,
    lastPublishedAt: null,
  });
});
