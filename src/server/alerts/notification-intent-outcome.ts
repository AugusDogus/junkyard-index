import type { ConfigCancelReason } from "./alert-config-repository";
import type { IntentCancellationReason } from "./durable-alert-delivery";

/**
 * Every last_error the code writes when it cancels a notification intent.
 * The alert monitor treats any other value, or none, as a failure.
 */
export type NotificationCancelReason =
  | IntentCancellationReason
  | ConfigCancelReason
  | "cancelled_at_search_alert_relaunch"
  | "owning_ingestion_run_abandoned";

/**
 * Why an intent was cancelled. Intended: the recipient or the system decided
 * the alert should not go out. Operator: a relaunch or an abandoned run
 * cancelled every pending intent on purpose, so the backstop ignores them.
 * Failure: an alert someone was owed was dropped.
 *
 * Adding a reason to the typed writers (IntentCancellationReason,
 * ConfigCancelReason) without classifying it here fails typecheck. The two
 * operator reasons are written by raw SQL in resume-search-alerts.ts and
 * durable-ingestion-repository.ts; a new raw-SQL reason is only caught at
 * runtime, as an unrecognized cancel reason.
 */
const CANCEL_REASONS = {
  // The recipient changed or deleted the search, or turned the channel off.
  saved_search_deleted: "intended",
  saved_search_owner_changed: "intended",
  saved_search_settings_changed: "intended",
  search_match_version_changed: "intended",
  alert_channel_disabled: "intended",
  // Also returned for an intent the alert check wrote with a stale start
  // sequence or channel config version (a check bug, not a recipient's
  // choice). Settings changes cancel those with their own reasons first, so
  // only the backstop catches it.
  channel_no_longer_eligible: "intended",
  // The recipient's plan no longer includes alerts.
  alert_entitlement_missing: "intended",
  alert_entitlement_ended: "intended",
  // An operator relaunch or an abandoned legacy ingestion run.
  cancelled_at_search_alert_relaunch: "operator",
  owning_ingestion_run_abandoned: "operator",
  // The alert check wrote an intent delivery cannot send.
  invalid_intent_payload: "failure",
  unknown_channel: "failure",
} as const satisfies Record<
  NotificationCancelReason,
  "intended" | "operator" | "failure"
>;

type FailedCancelReason = {
  [Reason in NotificationCancelReason]: (typeof CANCEL_REASONS)[Reason] extends "failure"
    ? Reason
    : never;
}[NotificationCancelReason];

/** How an intent created in the lookback failed to reach its recipient. */
export type NotificationIntentFailure =
  | FailedCancelReason
  | "unrecognized_cancel_reason"
  | "unrecognized_status";

/**
 * An intent that has failed this many sends counts as failing while delivery
 * keeps trying it: retries back off to a day apart and never give up, and a
 * delivery run that dies after its claim leaves the intent to be re-claimed
 * when the lease expires. Neither leaves anything deliverable waiting long.
 */
export const REPEATED_SEND_FAILURES = 3;

/** Intents created since `since`, counted by how they stand now. */
export type RecentNotificationIntents = {
  since: Date;
  groups: {
    status: string;
    channel: string;
    /** last_error, read only for cancelled intents. */
    cancelReason: string | null;
    intents: number;
  }[];
  /** Distinct recipients across those intents, except operator cancels. */
  recipients: number;
};

/**
 * Intents, created at any time, still retrying or re-claimed after at least
 * REPEATED_SEND_FAILURES failed sends, by channel.
 */
export type FailingNotificationSends = {
  channel: string;
  intents: number;
  recipients: number;
}[];

export type NotificationIntentOutcome =
  | { kind: "delivered" }
  | { kind: "outstanding" }
  | {
      kind: "cancelled";
      reason: NotificationCancelReason;
      by: "intended" | "operator";
    }
  | {
      kind: "failed";
      failure: NotificationIntentFailure;
      /** The unrecognized status or reason, only when it is a code token. */
      recorded: string | null;
    };

function isCancelReason(value: string): value is NotificationCancelReason {
  return Object.hasOwn(CANCEL_REASONS, value);
}

function isFailedCancelReason(
  reason: NotificationCancelReason,
): reason is FailedCancelReason {
  return CANCEL_REASONS[reason] === "failure";
}

// Code-written statuses and reasons are snake_case tokens. Anything else
// (a provider error left by a retry, say) may name a recipient, so it is
// never echoed by the public monitor.
function codeToken(value: string | null): string | null {
  return value !== null && /^[a-z][a-z0-9_]{0,63}$/.test(value) ? value : null;
}

export const NotificationIntentOutcome = {
  classify(
    group: RecentNotificationIntents["groups"][number],
  ): NotificationIntentOutcome {
    switch (group.status) {
      case "delivered":
        return { kind: "delivered" };
      // Repeated send failures are counted across all intents, not here.
      case "pending":
      case "sending":
      case "retry":
        return { kind: "outstanding" };
      case "cancelled": {
        const reason = group.cancelReason;
        if (reason === null || !isCancelReason(reason)) {
          return {
            kind: "failed",
            failure: "unrecognized_cancel_reason",
            recorded: codeToken(reason),
          };
        }
        if (isFailedCancelReason(reason)) {
          return { kind: "failed", failure: reason, recorded: null };
        }
        return { kind: "cancelled", reason, by: CANCEL_REASONS[reason] };
      }
      default:
        return {
          kind: "failed",
          failure: "unrecognized_status",
          recorded: codeToken(group.status),
        };
    }
  },

  /** Reasons an operator action records when it cancels pending intents. */
  operatorCancelReasons(): NotificationCancelReason[] {
    return Object.keys(CANCEL_REASONS)
      .filter(isCancelReason)
      .filter((reason) => CANCEL_REASONS[reason] === "operator");
  },

  /** Keeps a channel name only when it is a code token. */
  channel(channel: string): string {
    return codeToken(channel) ?? "unrecognized";
  },
} as const;
