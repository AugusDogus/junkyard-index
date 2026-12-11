import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";

class MissingBristolBaseline extends Schema.TaggedError<MissingBristolBaseline>()(
  "MissingBristolBaseline",
  {
    message: Schema.String,
  },
) {}

export const previousBristolAcceptedCount = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql`SELECT coalesce(
    (SELECT accepted FROM inventory.crawl_publication WHERE source='alshned' AND yard='bristol' ORDER BY day DESC LIMIT 1),
    (SELECT accepted FROM inventory.accepted_census_baseline WHERE source='alshned' AND yard='bristol')
  ) AS accepted`;

  const [row] = yield* Schema.decodeUnknownEffect(
    Schema.Tuple([
      Schema.Struct({ accepted: Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0))) }),
    ]),
  )(rows);

  if (row.accepted === null)
    return yield* new MissingBristolBaseline({
      message:
        "Bristol has no accepted publication baseline. Import its verified production source-run receipt before admitting a crawl.",
    });

  return row.accepted;
});
