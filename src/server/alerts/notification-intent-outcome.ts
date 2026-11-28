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
 * Whether a cancellation was meant: the recipient or the system decided the
 * alert should not go out. A failure means an alert someone was owed was
 * dropped. Adding a cancel reason without classifying it here fails typecheck.
 */
const CANCEL_REASONS = {
  // The recipient changed or deleted the search, or turned the channel off.
  saved_search_deleted: "intended",
  saved_search_owner_changed: "intended",
  saved_search_settings_changed: "intended",
  search_match_version_changed: "intended",
  alert_channel_disabled: "intended",
  channel_no_longer_eligible: "intended",
  // The recipient's plan no longer includes alerts.
  alert_entitlement_missing: "intended",
  alert_entitlement_ended: "intended",
  // An operator relaunch or an abandoned legacy ingestion run.
  cancelled_at_search_alert_relaunch: "intended",
  owning_ingestion_run_abandoned: "intended",
  // The alert check wrote an intent delivery cannot send.
  invalid_intent_payload: "failure",
  unknown_channel: "failure",
} as const satisfies Record<NotificationCancelReason, "intended" | "failure">;

type FailedCancelReason = {
  [Reason in NotificationCancelReason]: (typeof CANCEL_REASONS)[Reason] extends "failure"
    ? Reason
    : never;
}[NotificationCancelReason];

/** How an intent that did not reach its recipient failed. */
export type NotificationIntentFailure =
  | FailedCancelReason
  | "unrecognized_cancel_reason"
  | "unrecognized_status"
  | "repeated_send_failure";

/**
 * A retry that has failed this many sends is treated as a failure while it
 * keeps retrying: retries back off to a day apart and never give up, so a
 * provider that rejects every send never leaves anything deliverable for long.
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
    /** A retry that has failed at least REPEATED_SEND_FAILURES sends. */
    repeatedFailures: boolean;
    intents: number;
  }[];
  /** Distinct recipients across those intents. */
  recipients: number;
};

export type NotificationIntentOutcome =
  | { kind: "delivered" }
  | { kind: "outstanding" }
  | { kind: "cancelled"; reason: NotificationCancelReason }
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
      case "pending":
      case "sending":
        return { kind: "outstanding" };
      case "retry":
        return group.repeatedFailures
          ? { kind: "failed", failure: "repeated_send_failure", recorded: null }
          : { kind: "outstanding" };
      case "cancelled": {
        const reason = group.cancelReason;
        if (reason === null || !isCancelReason(reason)) {
          return {
            kind: "failed",
            failure: "unrecognized_cancel_reason",
            recorded: codeToken(reason),
          };
        }
        return isFailedCancelReason(reason)
          ? { kind: "failed", failure: reason, recorded: null }
          : { kind: "cancelled", reason };
      }
      default:
        return {
          kind: "failed",
          failure: "unrecognized_status",
          recorded: codeToken(group.status),
        };
    }
  },

  /** Keeps a channel name only when it is a code token. */
  channel(channel: string): string {
    return codeToken(channel) ?? "unrecognized";
  },
} as const;
