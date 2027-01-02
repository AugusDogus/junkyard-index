import { IngestionSource } from "@junkyard-index/inventory/source";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { createCrawlerPublication } from "./migrations/crawler-publication.ts";
import { addPublicationClock } from "./migrations/publication-clock.ts";
import { createSearchVisibility } from "./migrations/search-visibility.ts";
import { createSourceCensus } from "./migrations/source-census.ts";

/**
 * The visibility tables a schema with crawl publications still lacks, with nothing hidden.
 * Every source counts as unpublished, so the outage guard keeps old test yards visible.
 */
export const createVisibilityTables = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* createSourceCensus;
  yield* createSearchVisibility;
  yield* sql`INSERT INTO inventory.search_visibility VALUES (true, 0, '[]', '[{"source":"pyp","publishedAt":null}]')`;
});

/** Everything a visibility read needs. Run after `createInventory`. */
export const createVisibility = Effect.gen(function* () {
  yield* createCrawlerPublication;
  yield* addPublicationClock;
  yield* createVisibilityTables;
});

export const hideSources = Effect.fnUntraced(function* (sources: readonly IngestionSource[]) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`UPDATE inventory.search_visibility SET owner_hidden = ${JSON.stringify(sources)}::jsonb`;
});

/** Marks every source as just published, so a yard with an old `updated_at` is hidden as stale. */
export const publishEverySource = Effect.fnUntraced(function* (now: number) {
  const sql = yield* SqlClient.SqlClient;

  const publications = IngestionSource.literals.map((source) => ({ source, publishedAt: now }));

  yield* sql`UPDATE inventory.search_visibility SET captured_at = ${now},
    publications = ${JSON.stringify(publications)}::jsonb`;
});
