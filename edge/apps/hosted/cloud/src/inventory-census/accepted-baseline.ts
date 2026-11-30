import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";

class MissingCensusBaseline extends Schema.TaggedError<MissingCensusBaseline>()(
  "MissingCensusBaseline",
  {
    message: Schema.String,
  },
) {}

export const previousCensusCount = (source: string, yard: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const rows = yield* sql`SELECT coalesce(
    (SELECT accepted FROM inventory.crawl_publication WHERE source=${source} AND yard=${yard} ORDER BY day DESC LIMIT 1),
    (SELECT accepted FROM inventory.accepted_census_baseline WHERE source=${source} AND yard=${yard})
  ) AS accepted`;

    const [row] = yield* Schema.decodeUnknownEffect(
      Schema.Tuple([
        Schema.Struct({ accepted: Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0))) }),
      ]),
    )(rows);

    if (row.accepted === null)
      return yield* new MissingCensusBaseline({
        message: `${source}/${yard} has no accepted publication baseline. Import its verified production source-run receipt before admitting a crawl.`,
      });

    return row.accepted;
  });
