import { Effect, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { readHiddenSources } from "../search-visibility.ts";
import { readInboxEntitlement } from "./entitlement.ts";
import { liveDeliveryConfig, liveEmailContext, sendLiveMessages } from "./live-deliver.ts";
import { decodeRenderAlert, renderInbox, type RenderAlert } from "./render.ts";

const cancellation = Schema.Literals([
  "saved_search_deleted",
  "saved_search_owner_changed",
  "search_match_version_changed",
  "channel_no_longer_eligible",
]);

const claims = Schema.Array(
  Schema.Struct({
    id: Schema.NonEmptyString,
    group_id: Schema.NonEmptyString,
    user_id: Schema.NonEmptyString,
    saved_search_id: Schema.NonEmptyString,
    payload: Schema.String,
    cancellation: Schema.NullOr(cancellation),
  }),
);

class InboxConflict extends Schema.TaggedError<InboxConflict>()("InboxConflict", {
  message: Schema.String,
}) {}

type Outcome =
  | typeof cancellation.Type
  | "delivered"
  | "retry"
  | "alert_entitlement_missing"
  | "invalid_intent_payload";

const capture = Effect.fnUntraced(function* (channel: "email" | "discord", nowMs: number) {
  const sql = yield* SqlClient.SqlClient;
  const token = crypto.randomUUID();
  const at = new Date(nowMs).toISOString();

  const rows = yield* Schema.decodeUnknownEffect(claims)(
    yield* sql`SELECT * FROM alerts.claim_inbox_group(${channel},${token}::uuid,${at}::timestamptz)`,
  );

  const [first] = rows;
  const counts = { claimed: rows.length, captured: 0, cancelled: 0, retried: 0 };

  if (!first) return counts;

  const finish = Effect.fnUntraced(function* (ids: readonly string[], action: Outcome) {
    if (!ids.length) return;

    const [result] = yield* sql<{
      changed: number;
    }>`SELECT alerts.finish_inbox_group(${token}::uuid,
      ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb)),${action},${at}::timestamptz) AS changed`;

    if (result?.changed !== ids.length)
      return yield* new InboxConflict({
        message: "The inbox claim changed before its captured outcome was recorded.",
      });
  });

  const valid: { id: string; payload: RenderAlert }[] = [];

  for (const row of rows) {
    if (row.user_id !== first.user_id || row.group_id !== first.group_id)
      return yield* new InboxConflict({
        message: "The claimed digest contains different owners or groups.",
      });

    if (row.cancellation) {
      yield* finish([row.id], row.cancellation);
      counts.cancelled++;
      continue;
    }

    const parsed = yield* Effect.try(() => decodeRenderAlert(row.payload)).pipe(Effect.option);

    if (Option.isNone(parsed) || parsed.value.searchId !== row.saved_search_id) {
      yield* finish([row.id], "invalid_intent_payload");
      counts.cancelled++;
      continue;
    }

    valid.push({ id: row.id, payload: parsed.value });
  }

  if (!valid.length) return counts;
  const ids = valid.map((row) => row.id);
  const entitlement = yield* readInboxEntitlement(first.user_id, at);

  if (!entitlement) {
    yield* finish(ids, "retry");

    return { ...counts, retried: ids.length };
  }

  if (entitlement.tier !== "full") {
    yield* finish(ids, "alert_entitlement_missing");

    return { ...counts, cancelled: counts.cancelled + ids.length };
  }

  const hidden = yield* readHiddenSources(nowMs);
  const live = yield* liveDeliveryConfig;

  const emailContext = Option.isSome(live)
    ? liveEmailContext(first.user_id, live.value)
    : undefined;

  const messages = renderInbox(channel, valid, hidden, first.group_id, emailContext);

  for (const item of messages) {
    const key =
      item.channel === "discord" ? JSON.stringify([item.groupId, item.searchId]) : item.groupId;

    // Capturing and confirming share one Postgres transaction. A duplicate key
    // with different contents is an invariant failure, never a second delivery.
    const message = JSON.stringify(item.message);

    const inserted =
      yield* sql`INSERT INTO alerts.inbox_receipt(channel,delivery_key,message,created_at,entitlement_digest,entitlement_as_of)
      VALUES(${channel},${key},${message}::jsonb,${at}::timestamptz,${entitlement.digest},${entitlement.asOf}::timestamptz)
      ON CONFLICT DO NOTHING RETURNING 1`;

    if (!inserted.length)
      return yield* new InboxConflict({
        message: "The inbox delivery key was already captured. Reconcile the prior claim.",
      });
  }

  if (Option.isSome(live)) yield* sendLiveMessages(first.user_id, messages, live.value);

  yield* finish(ids, "delivered");

  return { ...counts, captured: messages.length };
});

export const captureInboxGroup = Effect.fnUntraced(function* (
  channel: "email" | "discord",
  nowMs: number,
) {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`SET TRANSACTION ISOLATION LEVEL SERIALIZABLE`;

      return yield* capture(channel, nowMs);
    }),
  );
});

export const captureInboxGroups = Effect.fnUntraced(function* (nowMs: number) {
  const email = yield* captureInboxGroup("email", nowMs);
  const discord = yield* captureInboxGroup("discord", nowMs);

  return { email, discord };
});
