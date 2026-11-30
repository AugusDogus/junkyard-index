import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { type Contact, normalizedWebsite, type YardRequest } from "./input.ts";

export const receiveContact = Effect.fnUntraced(function* (input: typeof Contact.Type) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO form_test_inbox.contact (name,email,message) VALUES (${input.name},${input.email},${input.message})`;
});

export const receiveYard = Effect.fnUntraced(function* (
  input: typeof YardRequest.Type,
  userId: string | null,
  rateKey: string,
) {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`SELECT pg_advisory_xact_lock(hashtextextended(${rateKey}, 0))`;

      const rows = yield* sql`INSERT INTO form_test_inbox.yard_request
      (yard_name,website,requester_email,client_distinct_id,user_id,rate_key)
      SELECT ${input.yardName},${normalizedWebsite(input)},${input.requesterEmail ?? null},${input.clientDistinctId ?? null},${userId},${rateKey}
      WHERE (SELECT COUNT(*) FROM form_test_inbox.yard_request 
        WHERE rate_key=${rateKey} AND received_at > clock_timestamp() - interval '1 hour') < 3
      RETURNING id`;

      const ids = yield* Schema.decodeUnknownEffect(
        Schema.Array(Schema.Struct({ id: Schema.String.check(Schema.isUUID(4)) })),
      )(rows);

      return ids[0]?.id ?? null;
    }),
  );
});
