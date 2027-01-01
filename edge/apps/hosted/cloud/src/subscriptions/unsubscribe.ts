import { createHmac, timingSafeEqual } from "node:crypto";
import { Effect, Redacted, Schema } from "effect";
import { SqlClient } from "effect/sql";

export const Unsubscribe = Schema.Struct({
  mode: Schema.Literals(["inspect", "done", "disable", "disable-user"]),
  id: Schema.NonEmptyString,
  token: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/iu)),
});

export type UnsubscribeState =
  | { readonly kind: "invalid" | "missing" | "done" }
  | { readonly kind: "already" | "confirm"; readonly name: string };

const Saved = Schema.Array(Schema.Struct({ name: Schema.String, enabled: Schema.Boolean }));

function valid(input: typeof Unsubscribe.Type, secret: Redacted.Redacted<string>) {
  const key = Redacted.value(secret);

  const scope =
    input.mode === "disable-user"
      ? createHmac("sha256", key).update("junkyard-index:user-unsubscribe:key").digest()
      : key;

  const expected = createHmac("sha256", scope).update(input.id).digest();

  return timingSafeEqual(expected, Buffer.from(input.token, "hex"));
}

export const unsubscribe = Effect.fnUntraced(function* (
  input: typeof Unsubscribe.Type,
  secret: Redacted.Redacted<string>,
): Effect.fn.Return<
  UnsubscribeState,
  Schema.SchemaError | import("effect/sql/SqlError").SqlError,
  SqlClient.SqlClient
> {
  const request = yield* Schema.decodeUnknownEffect(Unsubscribe)(input);

  if (!valid(request, secret)) return { kind: "invalid" };

  if (request.mode === "done") return { kind: "done" };
  const sql = yield* SqlClient.SqlClient;

  if (request.mode === "inspect") {
    const [row] = yield* Schema.decodeUnknownEffect(Saved)(
      yield* sql`SELECT name,email_alerts_enabled OR email_alerts_paused_for_billing AS enabled FROM alerts.saved_search WHERE id=${request.id}`,
    );

    if (!row) return { kind: "missing" };

    return { kind: row.enabled ? "confirm" : "already", name: row.name };
  }

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const owner =
        request.mode === "disable-user" ? sql`user_id=${request.id}` : sql`id=${request.id}`;

      const rows = yield* Schema.decodeUnknownEffect(
        Schema.Array(Schema.Struct({ id: Schema.String })),
      )(
        yield* sql`UPDATE alerts.saved_search SET email_alerts_enabled=false,email_alerts_paused_for_billing=false,
        email_config_version=email_config_version+1, updated_at=now() WHERE ${owner} RETURNING id`,
      );

      if (rows.length === 0)
        return request.mode === "disable"
          ? ({ kind: "missing" } as const)
          : ({ kind: "done" } as const);

      yield* sql`UPDATE alerts.search_notification_intent SET status='cancelled',
        cancelled_at=now(), claim_token=NULL,last_error='alert_channel_disabled'
        WHERE ${sql.in(
          "saved_search_id",
          rows.map((row) => row.id),
        )} AND channel='email'
        AND delivered_at IS NULL AND cancelled_at IS NULL`;

      return { kind: "done" } as const;
    }),
  );
});
