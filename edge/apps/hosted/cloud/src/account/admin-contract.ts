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

const AdminBillingDeliveryRowSchema = Schema.Struct({
  deliveryId: Schema.String,
  eventType: Schema.String,
  outcome: Schema.String,
  receivedAt: Schema.String,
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
    paidByTier: Schema.Array(
      Schema.Struct({
        tier: Schema.String,
        count: Schema.Number,
      }),
    ),
    recentDeliveries: Schema.Array(AdminBillingDeliveryRowSchema),
  }),
});

export type AdminDashboardState = typeof AdminDashboardStateSchema.Type;
