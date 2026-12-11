import { Effect } from "effect";
import { SqlClient } from "effect/sql";

export const addPublicationClock = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE inventory.crawl_publication ADD COLUMN committed_at bigint CHECK(committed_at >= started_at)`;
});
