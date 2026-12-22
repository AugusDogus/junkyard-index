import { Schema } from "effect";

export const AdminAction = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("toggle_source_pause"),
    source: Schema.NonEmptyString,
    paused: Schema.Boolean,
  }),
]);

export type AdminAction = typeof AdminAction.Type;

const AdminSourceRowSchema = Schema.Struct({
  source: Schema.NonEmptyString,
  todayDay: Schema.NullOr(Schema.String),
  todayPublished: Schema.Boolean,
  todayRejected: Schema.Boolean,
  todayResuming: Schema.Boolean,
  todayAttempts: Schema.Number,
  lastError: Schema.NullOr(Schema.String),
  lastCompletedAt: Schema.NullOr(Schema.Number),
  latestPublishedAt: Schema.NullOr(Schema.Number),
  liveVehicles: Schema.Number,
  liveYards: Schema.Number,
  runs14d: Schema.Number,
  published14d: Schema.Number,
  rejected14d: Schema.Number,
  ownerPaused: Schema.Boolean,
  flagPaused: Schema.Boolean,
});

export type AdminSourceRow = typeof AdminSourceRowSchema.Type;

const AdminAlertCheckRowSchema = Schema.Struct({
  id: Schema.NonEmptyString,
  day: Schema.String,
  status: Schema.String,
  startedAt: Schema.NullOr(Schema.String),
  completedAt: Schema.NullOr(Schema.String),
});

const AdminBillingProviderSchema = Schema.Literals(["stripe", "polar"]);

const AdminPaidTierRowSchema = Schema.Struct({
  provider: AdminBillingProviderSchema,
  tier: Schema.String,
  count: Schema.Number,
});

const AdminBillingDeliveryRowSchema = Schema.Struct({
  provider: AdminBillingProviderSchema,
  deliveryId: Schema.String,
  eventType: Schema.String,
  outcome: Schema.String,
  receivedAt: Schema.String,
});

const AdminBountiesSummarySchema = Schema.Struct({
  openCount: Schema.Number,
  openGrossCents: Schema.Number,
  inProgressCount: Schema.Number,
  fundedEscrowCount: Schema.Number,
  fundedEscrowCents: Schema.Number,
  completedCount: Schema.Number,
  completedGrossCents: Schema.Number,
  completedPlatformFeeCents: Schema.Number,
  pendingOffersCount: Schema.Number,
  pullersTotal: Schema.Number,
  pullersPayoutReady: Schema.Number,
});

const AdminDashboardStateSchema = Schema.Struct({
  generatedAt: Schema.NonEmptyString,
  todayDay: Schema.NonEmptyString,
  inventory: Schema.Struct({
    totalVehicles: Schema.Number,
    totalYards: Schema.Number,
    sourcesTotal: Schema.Number,
    sourcesPublishedToday: Schema.Number,
    sourcesResumingToday: Schema.Number,
    sourcesErroredToday: Schema.Number,
    sourcesRejectedToday: Schema.Number,
    sourcesPaused: Schema.Number,
  }),
  sources: Schema.Array(AdminSourceRowSchema),
  alerts: Schema.Struct({
    savedSearchesTotal: Schema.Number,
    emailEnabled: Schema.Number,
    discordEnabled: Schema.Number,
    quarantined: Schema.Number,
    deliveries7dEmail: Schema.Number,
    deliveries7dDiscord: Schema.Number,
    recentChecks: Schema.Array(AdminAlertCheckRowSchema),
  }),
  analytics: Schema.Struct({
    usersTotal: Schema.Number,
    usersVerified: Schema.Number,
    discordLinked: Schema.Number,
    discordInstalled: Schema.Number,
    signups7d: Schema.Number,
    signups30d: Schema.Number,
    paidByTier: Schema.Array(AdminPaidTierRowSchema),
    recentDeliveries: Schema.Array(AdminBillingDeliveryRowSchema),
    bounties: AdminBountiesSummarySchema,
  }),
});

export type AdminDashboardState = typeof AdminDashboardStateSchema.Type;
