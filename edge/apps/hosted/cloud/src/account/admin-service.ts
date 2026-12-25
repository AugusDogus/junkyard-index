import { Config, Effect, Option, Redacted, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { isCheckpointResumeError } from "../ingestion/schedule.ts";
import type { AdminAction, AdminDashboardState, AdminSourceRow } from "./admin-contract.ts";
import { deletedUserId } from "../yard-os/account-deletion.ts";
import { accountSession } from "./session.ts";

export type AdminReadResult =
  | { readonly ok: true; readonly state: AdminDashboardState }
  | { readonly ok: false; readonly status: 404 | 503 };

export type AdminMutateResult =
  | { readonly ok: true; readonly state: AdminDashboardState }
  | { readonly ok: false; readonly status: 400 | 404 | 503; readonly error: string };

const CountRow = Schema.Struct({ count: Schema.NumberFromString });

const PauseRow = Schema.Struct({
  owner_paused: Schema.Unknown,
  flag_paused: Schema.Unknown,
});

const SourceDaySummaryRow = Schema.Struct({
  source: Schema.NonEmptyString,
  latest_day: Schema.NullOr(Schema.String),
  today_published: Schema.Boolean,
  today_rejected: Schema.Boolean,
  today_attempts: Schema.Number,
  last_error: Schema.NullOr(Schema.String),
  last_completed_at: Schema.NullOr(Schema.String),
  runs_14d: Schema.NumberFromString,
  published_14d: Schema.NumberFromString,
  rejected_14d: Schema.NumberFromString,
});

const LiveSourceCountRow = Schema.Struct({
  source: Schema.NonEmptyString,
  live_vehicles: Schema.NumberFromString,
  live_yards: Schema.NumberFromString,
});

const LatestPubRow = Schema.Struct({
  source: Schema.NonEmptyString,
  latest_committed_at: Schema.NullOr(Schema.String),
});

const SavedSearchSummaryRow = Schema.Struct({
  total: Schema.NumberFromString,
  email_enabled: Schema.NumberFromString,
  discord_enabled: Schema.NumberFromString,
  quarantined: Schema.NumberFromString,
});

const DeliveryCountRow = Schema.Struct({
  channel: Schema.String,
  count: Schema.NumberFromString,
});

const AlertCheckDbRow = Schema.Struct({
  id: Schema.NonEmptyString,
  day: Schema.String,
  status: Schema.String,
  started_at: Schema.NullOr(Schema.String),
  completed_at: Schema.NullOr(Schema.String),
});

const UserSummaryRow = Schema.Struct({
  total: Schema.NumberFromString,
  verified: Schema.NumberFromString,
  discord_linked: Schema.NumberFromString,
  discord_installed: Schema.NumberFromString,
  signups_7d: Schema.NumberFromString,
  signups_30d: Schema.NumberFromString,
});

const PaidTierRow = Schema.Struct({
  tier: Schema.String,
  count: Schema.NumberFromString,
});

const BillingEventDbRow = Schema.Struct({
  delivery_id: Schema.String,
  event_type: Schema.String,
  outcome: Schema.String,
  received_at: Schema.String,
});

const BountySummaryDbRow = Schema.Struct({
  open_count: Schema.NumberFromString,
  open_gross_cents: Schema.NumberFromString,
  in_progress_count: Schema.NumberFromString,
  funded_escrow_count: Schema.NumberFromString,
  funded_escrow_cents: Schema.NumberFromString,
  completed_count: Schema.NumberFromString,
  completed_gross_cents: Schema.NumberFromString,
  completed_platform_fee_cents: Schema.NumberFromString,
});

const PullerSummaryDbRow = Schema.Struct({
  total: Schema.NumberFromString,
  payout_ready: Schema.NumberFromString,
});

function tierSortRank(tier: string): number {
  switch (tier) {
    case "full":
      return 0;
    case "full (trial)":
      return 1;
    case "lite":
      return 2;
    case "lite (trial)":
      return 3;
    case "needs_attention":
      return 4;
    case "free":
      return 5;
    case "none":
      return 6;
    default:
      return 99;
  }
}

const StringList = Schema.Array(Schema.String);
const decodeStringList = Schema.decodeUnknownOption(StringList);

function parseAdminUserIds(raw: string | undefined): ReadonlySet<string> {
  if (!raw) return new Set();

  return new Set(
    raw
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item.length > 0),
  );
}

function parseEpochMs(value: string | null): number | null {
  if (!value) return null;

  const num = Number(value);

  return Number.isFinite(num) ? num : null;
}

export function isCheckpointResumeMessage(message: string | null): boolean {
  return isCheckpointResumeError(message);
}

export function sourceSeverity(row: AdminSourceRow): number {
  if (row.lastError && !row.todayResuming && !row.todayPublished) return 0;

  if (row.todayRejected && !row.todayPublished) return 1;

  if (row.ownerPaused || row.flagPaused) return 2;

  if (row.todayResuming && !row.todayPublished) return 3;

  if (!row.todayPublished) return 4;

  return 5;
}

const requireAdminUser = Effect.fnUntraced(function* (
  cookie: string,
  secret: Redacted.Redacted<string>,
) {
  const configured = yield* Config.option(Config.NonEmptyString("ADMIN_USER_IDS"));

  if (Option.isNone(configured)) return null;

  const allowed = parseAdminUserIds(configured.value);

  if (allowed.size === 0) return null;

  const userId = yield* accountSession(cookie, secret);

  if (!userId || !allowed.has(userId)) return null;

  return userId;
});

export const loadAdminState = Effect.fnUntraced(function* () {
  const sql = yield* SqlClient.SqlClient;
  const now = new Date();
  const todayDay = now.toISOString().slice(0, 10);

  const [
    vehicleCountRows,
    yardCountRows,
    pauseRows,
    sourceDayRows,
    liveSourceRows,
    latestPubRows,
    savedSummaryRows,
    deliveryRows,
    alertCheckRows,
    userSummaryRows,
    stripeTierRows,
    polarTierRows,
    stripeEventRows,
    polarDeliveryRows,
    bountySummaryRows,
    pendingOfferCountRows,
    pullerSummaryRows,
  ] = yield* Effect.all(
    [
      sql`SELECT count(*)::text AS count FROM inventory.vehicle`.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(CountRow))),
      ),
      sql`SELECT count(*)::text AS count FROM inventory.yard`.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(CountRow))),
      ),
      sql`SELECT owner_paused, flag_paused FROM inventory.source_pause WHERE singleton = true LIMIT 1`.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(PauseRow))),
      ),
      sql`
        SELECT
          source,
          max(day)::text AS latest_day,
          bool_or(day = ${todayDay}::date AND published) AS today_published,
          bool_or(day = ${todayDay}::date AND validation_rejected) AS today_rejected,
          coalesce(max(CASE WHEN day = ${todayDay}::date THEN attempts ELSE 0 END), 0)::int AS today_attempts,
          (array_agg(last_error ORDER BY day DESC) FILTER (WHERE day = ${todayDay}::date AND last_error IS NOT NULL))[1] AS last_error,
          max(last_completed_at)::text AS last_completed_at,
          count(*) FILTER (WHERE day >= (${todayDay}::date - interval '14 days'))::text AS runs_14d,
          count(*) FILTER (WHERE day >= (${todayDay}::date - interval '14 days') AND published)::text AS published_14d,
          count(*) FILTER (WHERE day >= (${todayDay}::date - interval '14 days') AND validation_rejected)::text AS rejected_14d
        FROM inventory.ingestion_source_day
        WHERE day >= (${todayDay}::date - interval '30 days')
        GROUP BY source
      `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(SourceDaySummaryRow)))),
      sql`
        SELECT
          y.source,
          coalesce(v.cnt, 0)::text AS live_vehicles,
          count(*)::text AS live_yards
        FROM inventory.yard y
        LEFT JOIN (
          SELECT source, count(*) AS cnt FROM inventory.vehicle GROUP BY source
        ) v ON v.source = y.source
        GROUP BY y.source, v.cnt
      `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(LiveSourceCountRow)))),
      sql`
        SELECT source, max(committed_at)::text AS latest_committed_at
        FROM inventory.crawl_publication
        GROUP BY source
      `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(LatestPubRow)))),
      sql`
        SELECT
          count(*)::text AS total,
          count(*) FILTER (WHERE email_alerts_enabled)::text AS email_enabled,
          count(*) FILTER (WHERE discord_alerts_enabled)::text AS discord_enabled,
          count(*) FILTER (WHERE alert_quarantined_at IS NOT NULL)::text AS quarantined
        FROM alerts.saved_search
        WHERE NOT EXISTS (
          SELECT 1 FROM auth."user" u
          WHERE u.id = alerts.saved_search.user_id
            AND lower(coalesce(u.email, '')) LIKE 'qa-%@junkyardindex.com'
        )
      `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(SavedSearchSummaryRow)))),
      sql`
        SELECT channel, count(*)::text AS count
        FROM alerts.search_notification_delivery
        WHERE delivered_at >= now() - interval '7 days'
        GROUP BY channel
      `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(DeliveryCountRow)))),
      sql`
        SELECT
          id,
          day,
          status,
          to_char(started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS started_at,
          to_char(completed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS completed_at
        FROM alerts.search_alert_check
        ORDER BY started_at DESC NULLS LAST, day DESC
        LIMIT 10
      `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(AlertCheckDbRow)))),
      sql`
        SELECT
          count(*)::text AS total,
          count(*) FILTER (WHERE email_verified)::text AS verified,
          count(*) FILTER (WHERE coalesce(discord_id, '') <> '')::text AS discord_linked,
          count(*) FILTER (WHERE coalesce(discord_id, '') <> '' AND discord_app_installed)::text AS discord_installed,
          count(*) FILTER (WHERE created_at >= now() - interval '7 days')::text AS signups_7d,
          count(*) FILTER (WHERE created_at >= now() - interval '30 days')::text AS signups_30d
        FROM auth."user"
        WHERE lower(coalesce(email, '')) NOT LIKE 'qa-%@junkyardindex.com'
          AND id <> ${deletedUserId}
      `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(UserSummaryRow)))),
      sql`
        SELECT
          CASE
            WHEN overview = 'active-full' AND subscription->>'status' = 'trialing' THEN 'full (trial)'
            WHEN overview = 'active-full' THEN 'full'
            WHEN overview = 'active-lite' AND subscription->>'status' = 'trialing' THEN 'lite (trial)'
            WHEN overview = 'active-lite' THEN 'lite'
            ELSE overview
          END AS tier,
          count(*)::text AS count
        FROM billing.stripe_customer
        WHERE customer_id NOT LIKE 'cus_qa_internal_%'
          AND coalesce(subscription->>'qa', 'false') <> 'true'
          AND NOT EXISTS (
            SELECT 1 FROM auth."user" u
            WHERE u.id = billing.stripe_customer.user_id
              AND lower(coalesce(u.email, '')) LIKE 'qa-%@junkyardindex.com'
          )
        GROUP BY 1
        ORDER BY count(*) DESC, 1 ASC
      `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(PaidTierRow)))),
      sql`
        SELECT coalesce(tier, 'none') AS tier, count(*)::text AS count
        FROM billing.polar_customer
        WHERE NOT EXISTS (
          SELECT 1 FROM auth."user" u
          WHERE u.id = billing.polar_customer.user_id
            AND lower(coalesce(u.email, '')) LIKE 'qa-%@junkyardindex.com'
        )
        GROUP BY 1
        ORDER BY count(*) DESC, 1 ASC
      `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(PaidTierRow)))),
      sql`
        SELECT
          'stripe:' || customer_id || ':' || coalesce(digest, checkout_key::text, 'init') AS delivery_id,
          CASE
            WHEN overview IN ('active-full', 'active-lite') AND subscription->>'status' = 'trialing'
              THEN 'subscription.trialing (' || replace(overview, 'active-', '') || ')'
            WHEN overview IN ('active-full', 'active-lite') AND coalesce(subscription->>'cancel_at_period_end', 'false') = 'true'
              THEN 'subscription.cancel_scheduled (' || replace(overview, 'active-', '') || ')'
            WHEN overview IN ('active-full', 'active-lite')
              THEN 'subscription.active (' || replace(overview, 'active-', '') || ')'
            WHEN overview = 'needs_attention'
              THEN 'subscription.' || coalesce(subscription->>'status', 'needs_attention')
            WHEN checkout_expires_at IS NOT NULL
              THEN 'checkout.started'
            ELSE 'customer.synced'
          END AS event_type,
          CASE
            WHEN overview IN ('active-full', 'active-lite') THEN 'synced'
            WHEN overview = 'needs_attention' THEN 'needs_attention'
            WHEN checkout_expires_at IS NOT NULL AND checkout_expires_at > now() THEN 'checkout_open'
            WHEN checkout_expires_at IS NOT NULL THEN 'checkout_expired'
            ELSE 'none'
          END AS outcome,
          to_char(
            coalesce(synced_at, checkout_expires_at - interval '1 hour') AT TIME ZONE 'UTC',
            'YYYY-MM-DD"T"HH24:MI:SS"Z"'
          ) AS received_at
        FROM billing.stripe_customer
        WHERE (synced_at IS NOT NULL OR checkout_expires_at IS NOT NULL)
          AND customer_id NOT LIKE 'cus_qa_internal_%'
          AND coalesce(subscription->>'qa', 'false') <> 'true'
          AND NOT EXISTS (
            SELECT 1 FROM auth."user" u
            WHERE u.id = billing.stripe_customer.user_id
              AND lower(coalesce(u.email, '')) LIKE 'qa-%@junkyardindex.com'
          )
        ORDER BY coalesce(synced_at, checkout_expires_at - interval '1 hour') DESC
        LIMIT 15
      `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(BillingEventDbRow)))),
      sql`
        SELECT
          delivery_id,
          coalesce(event->>'type', 'unknown') AS event_type,
          outcome,
          to_char(received_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS received_at
        FROM billing.polar_delivery
        ORDER BY received_at DESC
        LIMIT 15
      `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(BillingEventDbRow)))),
      sql`
        SELECT
          count(*) FILTER (WHERE status = 'open')::text AS open_count,
          coalesce(sum(bounty_cents + shipping_cents) FILTER (WHERE status = 'open'), 0)::text AS open_gross_cents,
          count(*) FILTER (WHERE status IN ('claimed', 'pulled', 'shipped'))::text AS in_progress_count,
          count(*) FILTER (WHERE escrow_status IN ('funded_held', 'ready_for_payout'))::text AS funded_escrow_count,
          coalesce(sum(bounty_cents + shipping_cents) FILTER (WHERE escrow_status IN ('funded_held', 'ready_for_payout')), 0)::text AS funded_escrow_cents,
          count(*) FILTER (WHERE status = 'completed')::text AS completed_count,
          coalesce(sum(bounty_cents + shipping_cents) FILTER (WHERE status = 'completed'), 0)::text AS completed_gross_cents,
          coalesce(sum(platform_fee_cents) FILTER (WHERE status = 'completed'), 0)::text AS completed_platform_fee_cents
        FROM bounties.bounty
      `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(BountySummaryDbRow)))),
      sql`
        SELECT count(*) FILTER (WHERE status = 'pending')::text AS count
        FROM bounties.offer
      `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(CountRow)))),
      sql`
        SELECT
          count(*)::text AS total,
          count(*) FILTER (WHERE payout_status = 'enabled')::text AS payout_ready
        FROM bounties.puller_profile
      `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(PullerSummaryDbRow)))),
    ],
    { concurrency: "unbounded" },
  );

  const pauseRow = pauseRows[0];

  const ownerPaused = new Set(
    pauseRow ? Option.getOrElse(decodeStringList(pauseRow.owner_paused), () => []) : [],
  );

  const flagPaused = new Set(
    pauseRow ? Option.getOrElse(decodeStringList(pauseRow.flag_paused), () => []) : [],
  );

  const dayBySource = new Map(sourceDayRows.map((row) => [row.source, row]));
  const liveBySource = new Map(liveSourceRows.map((row) => [row.source, row]));
  const pubBySource = new Map(latestPubRows.map((row) => [row.source, row]));

  const allSources = new Set<string>([
    ...dayBySource.keys(),
    ...liveBySource.keys(),
    ...pubBySource.keys(),
    ...ownerPaused,
    ...flagPaused,
  ]);

  const sources: AdminSourceRow[] = [...allSources]
    .map((source): AdminSourceRow => {
      const day = dayBySource.get(source);
      const live = liveBySource.get(source);
      const pub = pubBySource.get(source);

      const todayPublished = day?.today_published ?? false;
      const todayRejected = day?.today_rejected ?? false;
      const lastError = day?.last_error ?? null;

      const todayResuming =
        !todayPublished && !todayRejected && isCheckpointResumeMessage(lastError);

      return {
        source,
        todayDay: day?.latest_day ?? null,
        todayPublished,
        todayRejected,
        todayResuming,
        todayAttempts: day?.today_attempts ?? 0,
        lastError,
        lastCompletedAt: parseEpochMs(day?.last_completed_at ?? null),
        latestPublishedAt: parseEpochMs(pub?.latest_committed_at ?? null),
        liveVehicles: live?.live_vehicles ?? 0,
        liveYards: live?.live_yards ?? 0,
        runs14d: day?.runs_14d ?? 0,
        published14d: day?.published_14d ?? 0,
        rejected14d: day?.rejected_14d ?? 0,
        ownerPaused: ownerPaused.has(source),
        flagPaused: flagPaused.has(source),
      };
    })
    .sort((a, b) => sourceSeverity(a) - sourceSeverity(b) || a.source.localeCompare(b.source));

  const savedSummary = savedSummaryRows[0];
  const userSummary = userSummaryRows[0];
  const bountySummary = bountySummaryRows[0];
  const pullerSummary = pullerSummaryRows[0];
  const deliveriesByChannel = new Map(deliveryRows.map((row) => [row.channel, row.count]));

  const paidByTier = [
    ...stripeTierRows.map((row) => ({
      provider: "stripe" as const,
      tier: row.tier,
      count: row.count,
    })),
    ...polarTierRows.map((row) => ({
      provider: "polar" as const,
      tier: row.tier,
      count: row.count,
    })),
  ].sort(
    (a, b) =>
      (a.provider === b.provider ? 0 : a.provider === "stripe" ? -1 : 1) ||
      tierSortRank(a.tier) - tierSortRank(b.tier) ||
      b.count - a.count ||
      a.tier.localeCompare(b.tier),
  );

  const recentDeliveries = [
    ...stripeEventRows.map((row) => ({
      provider: "stripe" as const,
      deliveryId: row.delivery_id,
      eventType: row.event_type,
      outcome: row.outcome,
      receivedAt: row.received_at,
    })),
    ...polarDeliveryRows.map((row) => ({
      provider: "polar" as const,
      deliveryId: row.delivery_id,
      eventType: row.event_type,
      outcome: row.outcome,
      receivedAt: row.received_at,
    })),
  ]
    .sort((a, b) => b.receivedAt.localeCompare(a.receivedAt))
    .slice(0, 15);

  const state: AdminDashboardState = {
    generatedAt: now.toISOString(),
    todayDay,
    inventory: {
      totalVehicles: vehicleCountRows[0]?.count ?? 0,
      totalYards: yardCountRows[0]?.count ?? 0,
      sourcesTotal: sources.length,
      sourcesPublishedToday: sources.filter((s) => s.todayPublished).length,
      sourcesResumingToday: sources.filter(
        (s) => s.todayResuming && !s.todayPublished && !s.ownerPaused && !s.flagPaused,
      ).length,
      sourcesErroredToday: sources.filter(
        (s) => Boolean(s.lastError) && !s.todayResuming && !s.todayPublished,
      ).length,
      sourcesRejectedToday: sources.filter((s) => s.todayRejected && !s.todayPublished).length,
      sourcesPaused: sources.filter((s) => s.ownerPaused || s.flagPaused).length,
    },
    sources,
    alerts: {
      savedSearchesTotal: savedSummary?.total ?? 0,
      emailEnabled: savedSummary?.email_enabled ?? 0,
      discordEnabled: savedSummary?.discord_enabled ?? 0,
      quarantined: savedSummary?.quarantined ?? 0,
      deliveries7dEmail: deliveriesByChannel.get("email") ?? 0,
      deliveries7dDiscord: deliveriesByChannel.get("discord") ?? 0,
      recentChecks: alertCheckRows.map((row) => ({
        id: row.id,
        day: row.day,
        status: row.status,
        startedAt: row.started_at,
        completedAt: row.completed_at,
      })),
    },
    analytics: {
      usersTotal: userSummary?.total ?? 0,
      usersVerified: userSummary?.verified ?? 0,
      discordLinked: userSummary?.discord_linked ?? 0,
      discordInstalled: userSummary?.discord_installed ?? 0,
      signups7d: userSummary?.signups_7d ?? 0,
      signups30d: userSummary?.signups_30d ?? 0,
      paidByTier,
      recentDeliveries,
      bounties: {
        openCount: bountySummary?.open_count ?? 0,
        openGrossCents: bountySummary?.open_gross_cents ?? 0,
        inProgressCount: bountySummary?.in_progress_count ?? 0,
        fundedEscrowCount: bountySummary?.funded_escrow_count ?? 0,
        fundedEscrowCents: bountySummary?.funded_escrow_cents ?? 0,
        completedCount: bountySummary?.completed_count ?? 0,
        completedGrossCents: bountySummary?.completed_gross_cents ?? 0,
        completedPlatformFeeCents: bountySummary?.completed_platform_fee_cents ?? 0,
        pendingOffersCount: pendingOfferCountRows[0]?.count ?? 0,
        pullersTotal: pullerSummary?.total ?? 0,
        pullersPayoutReady: pullerSummary?.payout_ready ?? 0,
      },
    },
  };

  return state;
});

export const readAdminDashboard = Effect.fnUntraced(function* (
  cookie: string,
  secret: Redacted.Redacted<string>,
): Effect.fn.Return<AdminReadResult, unknown, SqlClient.SqlClient> {
  const userId = yield* requireAdminUser(cookie, secret);

  if (!userId) return { ok: false, status: 404 };

  const state = yield* loadAdminState();

  return { ok: true, state };
});

export const mutateAdminDashboard = Effect.fnUntraced(function* (
  cookie: string,
  secret: Redacted.Redacted<string>,
  action: AdminAction,
): Effect.fn.Return<AdminMutateResult, unknown, SqlClient.SqlClient> {
  const userId = yield* requireAdminUser(cookie, secret);

  if (!userId) return { ok: false, status: 404, error: "Not found." };

  const sql = yield* SqlClient.SqlClient;

  if (action.kind === "toggle_source_pause") {
    const source = action.source.trim().toLowerCase();

    if (!/^[a-z0-9_-]{2,48}$/u.test(source)) {
      return { ok: false, status: 400, error: "Invalid source identifier." };
    }

    const [pauseRow] = yield* Schema.decodeUnknownEffect(Schema.Array(PauseRow))(
      yield* sql`SELECT owner_paused, flag_paused FROM inventory.source_pause WHERE singleton = true LIMIT 1`,
    );

    const next = new Set(
      pauseRow ? Option.getOrElse(decodeStringList(pauseRow.owner_paused), () => []) : [],
    );

    if (action.paused) next.add(source);
    else next.delete(source);

    const sorted = [...next].sort();
    const nowMs = Date.now();

    yield* sql`
      INSERT INTO inventory.source_pause (singleton, captured_at, owner_paused, flag_paused, authority)
      VALUES (true, ${nowMs}, ${JSON.stringify(sorted)}::jsonb, '[]'::jsonb, 'owner')
      ON CONFLICT (singleton) DO UPDATE
      SET owner_paused = ${JSON.stringify(sorted)}::jsonb,
          captured_at = ${nowMs}
    `;

    const state = yield* loadAdminState();

    return { ok: true, state };
  }

  return { ok: false, status: 400, error: "Unsupported admin action." };
});
