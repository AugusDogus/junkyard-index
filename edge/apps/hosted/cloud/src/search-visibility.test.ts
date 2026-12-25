import { PgliteClient } from "@effect/sql-pglite";
import { expect, test } from "bun:test";
import { IngestionSource } from "@junkyard-index/inventory/source";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { createCrawlerPublication } from "./migrations/crawler-publication.ts";
import { createInventory } from "./migrations/inventory.ts";
import { addPublicationClock } from "./migrations/publication-clock.ts";
import { createSearchVisibility } from "./migrations/search-visibility.ts";
import { createSourceCensus } from "./migrations/source-census.ts";
import { hiddenSourcesAt, readSourcePublicationFacts } from "./search-visibility.ts";

const now = 1_790_000_000_000;

const capture = {
  capturedAt: now,
  ownerHidden: ["pyp"] as const,
  publications: IngestionSource.literals.map((source) => ({
    source,
    publishedAt: source === "allied" ? now - 8 * 86_400_000 : now,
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
