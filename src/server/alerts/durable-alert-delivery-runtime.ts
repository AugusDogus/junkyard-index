import * as Sentry from "@sentry/nextjs";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "~/lib/db";
import { sendDiscordAlerts } from "~/lib/discord";
import { sendEmailDigest } from "~/lib/email";
import { hasPlanFeature } from "~/lib/plans";
import { savedSearch, searchNotificationIntent, user } from "~/schema";
import { getAuthoritativePlanTier } from "~/server/billing/user-plan";
import {
  deliverDurableAlertIntentBatch,
  type ClaimedNotificationIntent,
  type DurableAlertDeliveryOperations,
  type InvalidIntentPayloadReport,
} from "./durable-alert-delivery";
import {
  cancelClaimedNotificationIntents,
  claimNotificationIntentGroup,
  hasDeliverableNotificationIntent,
  markNotificationGroupDelivered,
} from "./notification-intent-claim";
import { parseNotificationIntentPayload } from "./notification-intent-payload";
import { ConsumerFlags } from "~/server/ingestion/consumer-flags";
import { loadHiddenSources } from "~/server/source-control/hidden-sources";
import { notificationDeliveryAllowed } from "./notification-delivery-trigger";
import { SearchAlertsFlag } from "./search-alerts-flag";

export const DELIVERY_LEASE_MS = 15 * 60 * 1000;

/** Whether a delivery workflow would find a notification to send now. */
export function hasDeliverableNotificationIntents(): Promise<boolean> {
  return hasDeliverableNotificationIntent({
    database: db,
    now: new Date(),
    leaseMs: DELIVERY_LEASE_MS,
  });
}

function claimedGroup(intents: readonly ClaimedNotificationIntent[]) {
  const first = intents[0];
  const claimToken = first?.claimToken;
  if (
    !first ||
    typeof claimToken !== "string" ||
    (first.channel !== "email" && first.channel !== "discord")
  ) {
    throw new Error("Cannot update an empty or unclaimed notification group.");
  }
  for (const intent of intents) {
    if (
      intent.claimToken !== claimToken ||
      intent.status !== "sending" ||
      intent.userId !== first.userId ||
      intent.channel !== first.channel
    ) {
      throw new Error(
        `Notification intent ${intent.id} does not share the active group claim.`,
      );
    }
  }
  return {
    claimToken,
    userId: first.userId,
    channel: first.channel,
    ids: intents.map(({ id }) => id),
    attempts: Math.max(...intents.map(({ attempts }) => attempts)),
  } as const;
}

const INVALID_PAYLOAD_CATEGORY = "alert-intent-invalid-payload";

// The intent ID names the alert check and saved search, never the recipient.
function reportInvalidIntentPayload(report: InvalidIntentPayloadReport) {
  try {
    Sentry.captureMessage(
      `Cancelled ${report.channel} alert intent ${report.intentId}: its stored payload failed the delivery schema (${report.issues.join("; ")}). The alert was not sent, and the saved search's window has already moved past these vehicles, so no later check re-creates it. Make the payload schema in src/server/alerts/notification-intent-payload.ts accept what the alert check writes, deploy, then re-queue intents with last_error = 'invalid_intent_payload'`,
      {
        level: "error",
        fingerprint: [INVALID_PAYLOAD_CATEGORY],
        tags: {
          failure_category: INVALID_PAYLOAD_CATEGORY,
          alert_channel: report.channel,
        },
        extra: { ...report },
      },
    );
  } catch (error) {
    console.error(
      `Could not report cancelled alert intent ${report.intentId} to Sentry`,
      error,
    );
  }
}

const operations: DurableAlertDeliveryOperations = {
  alertsEnabled: async () => {
    const [consumer, alerts] = await Promise.all([
      ConsumerFlags.mode("notification-delivery"),
      SearchAlertsFlag.mode(),
    ]);
    return notificationDeliveryAllowed({ consumer, alerts });
  },
  claimEmailGroup: () => {
    const now = new Date();
    return claimNotificationIntentGroup({
      channel: "email",
      database: db,
      now,
      leaseMs: DELIVERY_LEASE_MS,
      claimToken: crypto.randomUUID(),
    });
  },
  claimDiscordGroup: () => {
    const now = new Date();
    return claimNotificationIntentGroup({
      channel: "discord",
      database: db,
      now,
      leaseMs: DELIVERY_LEASE_MS,
      claimToken: crypto.randomUUID(),
    });
  },
  loadTargets: async (savedSearchIds) => {
    if (savedSearchIds.length === 0) return [];
    return db
      .select({
        searchId: savedSearch.id,
        userId: savedSearch.userId,
        searchMatchVersion: savedSearch.searchMatchVersion,
        emailConfigVersion: savedSearch.emailConfigVersion,
        discordConfigVersion: savedSearch.discordConfigVersion,
        emailAlertsEnabled: savedSearch.emailAlertsEnabled,
        discordAlertsEnabled: savedSearch.discordAlertsEnabled,
        emailStartSequence: savedSearch.emailStartSequence,
        discordStartSequence: savedSearch.discordStartSequence,
        email: user.email,
        discordId: user.discordId,
        discordAppInstalled: user.discordAppInstalled,
      })
      .from(savedSearch)
      .innerJoin(user, eq(user.id, savedSearch.userId))
      .where(inArray(savedSearch.id, savedSearchIds));
  },
  parsePayload: parseNotificationIntentPayload,
  reportInvalidPayload: reportInvalidIntentPayload,
  hasAlertEntitlement: async (userId) => {
    const tier = await getAuthoritativePlanTier(userId);
    return hasPlanFeature(tier, "alerts");
  },
  // Read per send, so a source hidden after the alert was queued still
  // links nowhere.
  sendEmailDigest: async (recipient, digest, options) =>
    sendEmailDigest(recipient, digest, {
      ...options,
      hiddenSources: await loadHiddenSources(db, new Date()),
    }),
  sendDiscordAlerts: async (discordUserId, alerts, options) =>
    sendDiscordAlerts(discordUserId, alerts, {
      ...options,
      hiddenSources: await loadHiddenSources(db, new Date()),
    }),
  cancelIntents: async (intents, reason) => {
    const claim = claimedGroup(intents);
    await cancelClaimedNotificationIntents({
      database: db,
      intentIds: claim.ids,
      claimToken: claim.claimToken,
      reason,
    });
  },
  retryIntents: async (intents, error) => {
    const claim = claimedGroup(intents);
    const delayMs = Math.min(
      24 * 60 * 60 * 1000,
      60 * 60 * 1000 * 2 ** Math.min(5, claim.attempts),
    );
    await db
      .update(searchNotificationIntent)
      .set({
        status: "retry",
        claimToken: null,
        lastError: error,
        nextAttemptAt: new Date(Date.now() + delayMs),
      })
      .where(
        and(
          inArray(searchNotificationIntent.id, claim.ids),
          eq(searchNotificationIntent.status, "sending"),
          eq(searchNotificationIntent.claimToken, claim.claimToken),
        ),
      );
  },
  markDelivered: async (intents) => {
    const claim = claimedGroup(intents);
    await markNotificationGroupDelivered({
      database: db,
      userId: claim.userId,
      channel: claim.channel,
      intentIds: claim.ids,
      claimToken: claim.claimToken,
      now: new Date(),
    });
  },
};

export function deliverDurableAlertIntentsBatch() {
  return deliverDurableAlertIntentBatch(operations);
}
