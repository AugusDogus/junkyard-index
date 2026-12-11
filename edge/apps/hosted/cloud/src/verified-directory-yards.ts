import { DirectoryMetadata } from "@junkyard-index/inventory/directory-catalog";
import { ChainCapture } from "@junkyard-index/inventory/chain-directory";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";

export class DirectoryPublicationFailed extends Schema.TaggedError<DirectoryPublicationFailed>()(
  "DirectoryPublicationFailed",
  { message: Schema.String },
) {}

const InventoryRow = Schema.Struct({
  source: Schema.NonEmptyString,
  code: Schema.NonEmptyString,
  count: Schema.Int,
  metadata: Schema.NullOr(DirectoryMetadata),
});

export const verifiedDirectoryYards = Effect.fnUntraced(function* (
  capture: typeof ChainCapture.Type,
) {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* Schema.decodeUnknownEffect(Schema.Array(InventoryRow))(
    yield* sql`
      SELECT v.source,v.code,v.count,
        CASE WHEN y.code IS NOT NULL THEN jsonb_build_object('name',y.name,'city',y.city,'state',y.state,'operator',y.operator) END AS metadata
      FROM (SELECT source,location_code AS code,count(*)::int AS count FROM inventory.vehicle
        WHERE missing_since_at IS NULL GROUP BY 1,2) v LEFT JOIN inventory.yard y USING(source,code)`,
  );

  const inventory = new Map(rows.map((row) => [row.source + ":" + row.code, row]));
  const yards = [];

  for (const yard of capture.yards) {
    const key = yard.source + ":" + yard.code;
    const row = inventory.get(key);

    if (!row || row.count !== yard.count)
      return yield* new DirectoryPublicationFailed({
        message: `Yard ${key} has ${row?.count ?? 0} live vehicles in Postgres and ${yard.count} in the directory. Reconcile the publication.`,
      });
    inventory.delete(key);
    yards.push({ ...yard, metadata: row.metadata, count: row.count });
  }

  if (inventory.size)
    return yield* new DirectoryPublicationFailed({
      message: `Postgres has ${inventory.size} additional live yards. Reconcile the publication.`,
    });

  return yield* Schema.decodeUnknownEffect(ChainCapture.fields.yards)(yards);
});
