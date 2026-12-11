import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";

const Projection = Schema.Tuple([
  Schema.Struct({ verified: Schema.Boolean, committedAt: Schema.NullOr(Schema.Int) }),
]);

export const readSearchHealth = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Native publication commits after writing search rows and counts in the same
  // transaction. The verified count receipt is invalidated whenever either
  // projection input changes outside a complete publication.
  const [projection] = yield* Schema.decodeUnknownEffect(Projection)(
    yield* sql`SELECT
      COALESCE((SELECT valid FROM search.default_count_receipt WHERE singleton),false) AS verified,
      (SELECT max(committed_at)::float8 FROM inventory.crawl_publication) AS "committedAt"`,
  );

  return {
    status: projection.verified ? "healthy" : "unhealthy",
    mode: "atomic",
    lastSuccessAt:
      projection.committedAt === null ? null : new Date(projection.committedAt).toISOString(),
    problems: projection.verified
      ? []
      : [
          "No verified live search projection. Check the candidate publication and rebuild the search projection before cutover.",
        ],
  };
});
