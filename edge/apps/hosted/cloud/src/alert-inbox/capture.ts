import { Effect, Option, Result, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { liveMatches, type RequestMatches } from "../bounties/request-matches.ts";
import { readNearbyOpenBounties, readRecipientAlertLocation } from "../bounties/nearby.ts";
import { readSearchVisibility } from "../search-visibility.ts";
import { emitOpsWebhook } from "../telemetry/ops-webhook.ts";
import { readInboxEntitlement } from "./entitlement.ts";
import {
  liveDeliveryConfig,
  liveEmailContext,
  readAlertRecipient,
  sendSingleLiveMessage,
  type AlertRecipient,
  type LiveDeliveryConfig,
} from "./live-deliver.ts";
import {
  decodeRenderAlert,
  renderInbox,
  type RenderAlert,
  type RenderedMessage,
} from "./render.ts";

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

interface LiveDeliveryPlan {
  readonly token: string;
  readonly at: string;
  readonly channel: "email" | "discord";
  readonly recipient: AlertRecipient;
  readonly liveConfig: LiveDeliveryConfig;
  readonly entitlement: { readonly digest: string; readonly asOf: string };
  readonly messages: readonly RenderedMessage[];
  readonly valid: readonly { readonly id: string; readonly searchId: string }[];
  readonly counts: { claimed: number; captured: number; cancelled: number; retried: number };
}

const finishGroup = Effect.fnUntraced(function* (
  token: string,
  ids: readonly string[],
  action: Outcome,
  at: string,
) {
  if (!ids.length) return;
  const sql = yield* SqlClient.SqlClient;

  const [result] = yield* sql<{
    changed: number;
  }>`SELECT alerts.finish_inbox_group(${token}::uuid,
    ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb)),${action},${at}::timestamptz) AS changed`;

  if (result?.changed !== ids.length)
    return yield* new InboxConflict({
      message: "The inbox claim changed before its captured outcome was recorded.",
    });
});

const claimAndPrepare = Effect.fnUntraced(function* (
  channel: "email" | "discord",
  nowMs: number,
  live: Option.Option<LiveDeliveryConfig>,
  matches: RequestMatches,
) {
  const sql = yield* SqlClient.SqlClient;
  const token = crypto.randomUUID();
  const at = new Date(nowMs).toISOString();

  const rows = yield* Schema.decodeUnknownEffect(claims)(
    yield* sql`SELECT * FROM alerts.claim_inbox_group(${channel},${token}::uuid,${at}::timestamptz)`,
  );

  const [first] = rows;
  const counts = { claimed: rows.length, captured: 0, cancelled: 0, retried: 0 };

  if (!first) return { kind: "done" as const, counts };

  const valid: { id: string; payload: RenderAlert }[] = [];

  for (const row of rows) {
    if (row.user_id !== first.user_id || row.group_id !== first.group_id)
      return yield* new InboxConflict({
        message: "The claimed digest contains different owners or groups.",
      });

    if (row.cancellation) {
      yield* finishGroup(token, [row.id], row.cancellation, at);
      counts.cancelled++;
      continue;
    }

    const parsed = yield* Effect.try(() => decodeRenderAlert(row.payload)).pipe(Effect.option);

    if (Option.isNone(parsed) || parsed.value.searchId !== row.saved_search_id) {
      yield* finishGroup(token, [row.id], "invalid_intent_payload", at);
      counts.cancelled++;
      continue;
    }

    valid.push({ id: row.id, payload: parsed.value });
  }

  if (!valid.length) return { kind: "done" as const, counts };
  const ids = valid.map((row) => row.id);
  const entitlement = yield* readInboxEntitlement(first.user_id, at);

  if (!entitlement) {
    yield* finishGroup(token, ids, "retry", at);

    return { kind: "done" as const, counts: { ...counts, retried: ids.length } };
  }

  if (entitlement.tier !== "full") {
    yield* finishGroup(token, ids, "alert_entitlement_missing", at);

    return {
      kind: "done" as const,
      counts: { ...counts, cancelled: counts.cancelled + ids.length },
    };
  }

  const visibility = yield* readSearchVisibility(nowMs);

  const nearbyBounties =
    channel === "email"
      ? yield* Effect.gen(function* () {
          const loc = yield* readRecipientAlertLocation(
            first.user_id,
            valid.map((row) => row.payload.searchId),
          );

          if (!loc) return null;
          const summary = yield* readNearbyOpenBounties(loc, loc.zip, 60, matches);

          return summary.count > 0 ? summary : null;
        }).pipe(Effect.orElseSucceed(() => null))
      : null;

  const baseEmailContext = Option.isSome(live)
    ? liveEmailContext(first.user_id, live.value)
    : undefined;

  const emailContext = baseEmailContext
    ? { ...baseEmailContext, ...(nearbyBounties ? { nearbyBounties } : undefined) }
    : nearbyBounties
      ? {
          origin: "https://test-inbox.invalid",
          unsubscribeKey: "junkyard-test-inbox-fixture",
          accountId: first.user_id,
          nearbyBounties,
        }
      : undefined;

  const messages = renderInbox(
    channel,
    valid,
    visibility.hiddenSources,
    first.group_id,
    emailContext,
    visibility.hiddenYards,
  );

  if (Option.isNone(live)) {
    for (const item of messages) {
      const key =
        item.channel === "discord" ? JSON.stringify([item.groupId, item.searchId]) : item.groupId;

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

    yield* finishGroup(token, ids, "delivered", at);

    return { kind: "done" as const, counts: { ...counts, captured: messages.length } };
  }

  const recipient = yield* readAlertRecipient(first.user_id);

  const plan: LiveDeliveryPlan = {
    token,
    at,
    channel,
    recipient,
    liveConfig: live.value,
    entitlement,
    messages,
    valid: valid.map((row) => ({ id: row.id, searchId: row.payload.searchId })),
    counts,
  };

  return { kind: "live" as const, plan };
});

export const captureInboxGroup = Effect.fnUntraced(function* (
  channel: "email" | "discord",
  nowMs: number,
  matches: RequestMatches = liveMatches,
) {
  const sql = yield* SqlClient.SqlClient;
  const live = yield* liveDeliveryConfig;

  const prepared = yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`SET TRANSACTION ISOLATION LEVEL SERIALIZABLE`;

      return yield* claimAndPrepare(channel, nowMs, live, matches);
    }),
  );

  if (prepared.kind === "done") return prepared.counts;

  const { plan } = prepared;
  const succeeded: RenderedMessage[] = [];
  const deliveredIds: string[] = [];
  const failedIds: string[] = [];

  // Send external Nightmail / Discord HTTP requests outside any Postgres transaction
  // so transient errors record retry attempts instead of rolling back state.
  for (const item of plan.messages) {
    const outcome = yield* sendSingleLiveMessage(plan.recipient, item, plan.liveConfig).pipe(
      Effect.result,
    );

    const itemIds =
      item.channel === "discord"
        ? plan.valid.filter((row) => row.searchId === item.searchId).map((row) => row.id)
        : plan.valid.map((row) => row.id);

    if (Result.isSuccess(outcome)) {
      succeeded.push(item);
      deliveredIds.push(...itemIds);
    } else {
      failedIds.push(...itemIds);
    }
  }

  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`SET TRANSACTION ISOLATION LEVEL SERIALIZABLE`;

      for (const item of succeeded) {
        const key =
          item.channel === "discord" ? JSON.stringify([item.groupId, item.searchId]) : item.groupId;

        const message = JSON.stringify(item.message);

        yield* sql`INSERT INTO alerts.inbox_receipt(channel,delivery_key,message,created_at,entitlement_digest,entitlement_as_of)
          VALUES(${plan.channel},${key},${message}::jsonb,${plan.at}::timestamptz,${plan.entitlement.digest},${plan.entitlement.asOf}::timestamptz)
          ON CONFLICT DO NOTHING`;
      }

      if (deliveredIds.length) yield* finishGroup(plan.token, deliveredIds, "delivered", plan.at);

      if (failedIds.length) yield* finishGroup(plan.token, failedIds, "retry", plan.at);
    }),
  );

  if (failedIds.length > 0) {
    yield* emitOpsWebhook({
      event: "alerts.delivery_failed",
      key: `${plan.at.slice(0, 10)}:${plan.channel}`,
      data: { channel: plan.channel, failedCount: failedIds.length, at: plan.at },
    });
  }

  return {
    ...plan.counts,
    captured: succeeded.length,
    retried: plan.counts.retried + failedIds.length,
  };
});

const MAX_GROUPS_PER_CHANNEL_PER_TICK = 10;

const drainChannel = Effect.fnUntraced(function* (
  channel: "email" | "discord",
  nowMs: number,
  matches: RequestMatches,
) {
  let claimed = 0;
  let captured = 0;
  let cancelled = 0;
  let retried = 0;

  for (let i = 0; i < MAX_GROUPS_PER_CHANNEL_PER_TICK; i += 1) {
    const step = yield* captureInboxGroup(channel, nowMs, matches);
    claimed += step.claimed;
    captured += step.captured;
    cancelled += step.cancelled;
    retried += step.retried;

    if (step.claimed === 0) break;
  }

  return { claimed, captured, cancelled, retried };
});

export const captureInboxGroups = Effect.fnUntraced(function* (
  nowMs: number,
  matches: RequestMatches = liveMatches,
) {
  const email = yield* drainChannel("email", nowMs, matches);
  const discord = yield* drainChannel("discord", nowMs, matches);

  return { email, discord };
});
