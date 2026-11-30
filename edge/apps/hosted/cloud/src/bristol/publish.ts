import { readBristolClosure } from "@junkyard-index/crawlers/bristol-closure";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { previousBristolAcceptedCount } from "./accepted-baseline.ts";
import { bristolMode, sealBristolPair } from "./paired-document.ts";
import { reconcileCensusInventory } from "../inventory-census/reconcile.ts";

const epoch = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 8640000000000000 }));
const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));

const run = Schema.Struct({
  day: Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/)),
  startedAt: epoch,
  digest,
}).check(Schema.makeFilter((r) => new Date(r.startedAt).toISOString().slice(0, 10) === r.day));

const receipt = Schema.Struct({
  ...run.fields,
  committedAt: epoch,
  accepted: Schema.Int.check(Schema.isGreaterThan(0)),
  observed: Schema.Natural,
});

class PublicationConflict extends Schema.TaggedError<PublicationConflict>()("PublicationConflict", {
  message: Schema.String,
}) {}

export function publishBristol(input: typeof run.Type, raw: string, pairedDocuments?: number) {
  return Effect.gen(function* () {
    const { day, startedAt, digest } = yield* Schema.decodeUnknownEffect(run)(input);
    const sql = yield* SqlClient.SqlClient;

    return yield* sql.withTransaction(
      Effect.gen(function* () {
        // Serialize competing publications before reading the baseline, owners or facets.
        // Whole-snapshot reconciliation takes the ledger before the inventory locks as well.
        yield* sql`LOCK TABLE inventory.publication_bootstrap,inventory.crawl_publication,inventory.accepted_census_baseline,inventory.vehicle_departure,inventory.yard_arrival_baseline,inventory.vin_decode_cache,inventory.yard,inventory.vehicle,search.vehicle,search.facet_count IN SHARE ROW EXCLUSIVE MODE`;

        if (pairedDocuments !== undefined) yield* sealBristolPair(day, startedAt, pairedDocuments);
        else if ((yield* bristolMode(day)) !== "independent")
          return yield* new PublicationConflict({
            message:
              "Bristol is paired or fenced for Vercel fallback. Refusing independent publication.",
          });
        const fields = sql`day::text AS day,started_at::double precision AS "startedAt",digest,committed_at::double precision AS "committedAt",accepted,observed`;

        const rows = yield* Schema.decodeUnknownEffect(Schema.Array(receipt))(
          yield* sql`SELECT ${fields} FROM inventory.crawl_publication WHERE source='alshned' AND yard='bristol' AND day=${day}::date`,
        );

        const existing = rows[0];

        if (existing) {
          if (existing.digest !== digest || existing.startedAt !== startedAt)
            return yield* new PublicationConflict({
              message:
                "A different Bristol run already published this UTC day. Reconcile its immutable receipt.",
            });

          return existing;
        }

        if (
          (yield* sql`SELECT FROM inventory.crawl_publication WHERE source='alshned' AND yard='bristol' AND day>${day}::date LIMIT 1`)
            .length
        )
          return yield* new PublicationConflict({
            message:
              "Bristol has a newer accepted census. Preserve the current inventory and inspect the older run.",
          });

        if (
          (yield* sql`SELECT FROM inventory.accepted_census_baseline WHERE source='alshned' AND yard='bristol' AND published_at > ${startedAt}`)
            .length
        )
          return yield* new PublicationConflict({
            message:
              "Bristol crawl predates its production bootstrap. Preserve the newer inventory.",
          });
        const previous = yield* previousBristolAcceptedCount;
        const closed = yield* readBristolClosure(raw, digest, previous);

        const [{ ms }] = yield* Schema.decodeUnknownEffect(
          Schema.Tuple([Schema.Struct({ ms: epoch })]),
        )(
          yield* sql`SELECT floor(extract(epoch FROM clock_timestamp())*1000)::double precision AS ms`,
        );

        if (ms < startedAt)
          return yield* new PublicationConflict({
            message:
              "Bristol crawl start is ahead of the publication clock. Inspect the native Workflow and database timestamps.",
          });
        yield* reconcileCensusInventory(closed, ms);

        const [stored] = yield* Schema.decodeUnknownEffect(Schema.Tuple([receipt]))(
          yield* sql`INSERT INTO inventory.crawl_publication(source,yard,day,started_at,digest,committed_at,accepted,observed) VALUES('alshned','bristol',${day}::date,${startedAt},${digest},${ms},${closed.vehicles.length},${closed.observedVins.length}) RETURNING ${fields}`,
        );

        return stored;
      }),
    );
  });
}
