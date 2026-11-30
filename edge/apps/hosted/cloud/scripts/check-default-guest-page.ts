import { PgClient } from "@effect/sql-pg";
import { searchGuest } from "@junkyard-index/search/dashboard";
import { Config, Effect } from "effect";
import assert from "node:assert/strict";

const [expectedHits, expectedExtra] = process.argv.slice(2);

await Effect.runPromise(
  Effect.gen(function* () {
    const url = yield* Config.Redacted("PG_MIGRATION_URL");

    const page = yield* searchGuest(new URLSearchParams(), 1_790_000_000_000, []).pipe(
      Effect.provide(PgClient.layer({ url, maxConnections: 1, prepare: false })),
    );

    assert.equal(page.nbHits, Number(expectedHits));
    assert.equal(page.extraFullServiceCount, Number(expectedExtra));
    assert.equal(page.hits.length, Number(expectedHits));
    assert.equal(new Set(page.hits.map((hit) => hit.vin)).size, Number(expectedHits));
  }),
);
