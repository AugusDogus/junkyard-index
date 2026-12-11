import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { failed } from "../auth-transfer/snapshot.ts";
import type { Generation } from "./model.ts";

export const prepareRelease = Effect.fnUntraced(function* (
  polarGeneration: string,
  next: typeof Generation.Type,
  digest: string,
) {
  const sql = yield* SqlClient.SqlClient;

  const [writer] = yield* Schema.decodeUnknownEffect(
    Schema.Array(Schema.Struct({ revision: Schema.String })),
  )(
    yield* sql`SELECT revision::text FROM billing.polar_writer
    WHERE singleton AND mode='fenced' AND revision>0 AND environment=${next.environment}
      AND organization_id=${next.organization_id} AND candidate_generation=${polarGeneration}
      AND grant_id IS NOT DISTINCT FROM ${next.grant_id}::uuid FOR UPDATE`,
  );

  if (!writer)
    return yield* failed(
      "The durable Polar writer is not fenced at the archived grant and candidate generation. Keep both ingresses closed.",
    );

  const existing =
    yield* sql`SELECT 1 FROM billing.polar_rollback_release WHERE writer_revision=${writer.revision}::bigint`;

  const match = sql`SELECT 1 FROM billing.polar_rollback_release WHERE writer_revision=${writer.revision}::bigint
    AND environment=${next.environment} AND organization_id=${next.organization_id}
    AND legacy_generation=${next.generation} AND read_end=${next.read_end} AND snapshot_digest=${digest}
    AND previous_grant IS NOT DISTINCT FROM ${next.grant_id}::uuid`;

  if (existing.length && !(yield* match).length)
    return yield* failed(
      "This fenced writer revision already released a different recovery image.",
    );

  return Effect.gen(function* () {
    if (!existing.length)
      yield* sql`INSERT INTO billing.polar_rollback_release(writer_revision,environment,organization_id,legacy_generation,read_end,snapshot_digest,previous_grant)
        VALUES(${writer.revision}::bigint,${next.environment},${next.organization_id},${next.generation},${next.read_end},${digest},${next.grant_id}::uuid)`;

    if (!(yield* match).length)
      return yield* failed(
        "Recovery release readback differs. Keep the legacy writer fenced and retry the same archive.",
      );
  });
});
