import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { PolarConflict, type PolarEvent } from "./polar-event.ts";

const conflict = (message: string) => new PolarConflict({ message });

export const applyFencedBillingChanges = Effect.fnUntraced(function* (
  event: PolarEvent,
  tier: "lite" | "free" | "full",
) {
  const sql = yield* SqlClient.SqlClient;

  // Only the fenced offline replay can reach application tables. Both operation and
  // alert changes are journaled under the same transaction for the SQLite recovery.
  const [armed] =
    yield* sql`SELECT 1 FROM billing.operation_generation b JOIN alerts.transfer_generation a
    ON a.auth_generation=b.auth_generation JOIN auth_transfer.baseline u ON u.generation=a.auth_generation
    WHERE b.singleton AND a.singleton AND u.singleton FOR SHARE OF a,b,u`;

  if (!armed)
    return yield* conflict(
      "Arm matching auth, billing and alert rollback generations before replay.",
    );

  if (event.type === "subscription.created") {
    const [operation] = yield* sql<{
      state: string;
      checkout_id: string | null;
    }>`SELECT o.state,c.checkout_id
      FROM billing.billing_operation o LEFT JOIN billing.checkout_origin c USING(user_id) WHERE o.user_id=${event.externalId}
      FOR UPDATE OF o`;

    if (!operation || !["checkout_claimed", "checkout_open"].includes(operation.state)) return;

    if (!event.checkoutId || operation.checkout_id !== event.checkoutId)
      return yield* conflict(
        "The current local checkout has no matching verified Polar checkout ID. Settle its claim before replay.",
      );

    const completed =
      yield* sql`UPDATE billing.billing_operation SET state = CASE WHEN state='checkout_claimed' THEN 'checkout_completed_claimed'
      ELSE 'checkout_completed' END WHERE user_id=${event.externalId} AND state IN ('checkout_claimed','checkout_open')
      AND EXISTS(SELECT 1 FROM billing.checkout_origin WHERE user_id=${event.externalId} AND checkout_id=${event.checkoutId})
      RETURNING user_id`;

    if (completed.length !== 1)
      return yield* conflict("The checkout binding changed during fenced replay.");
  } else if (tier !== "full") {
    // A delayed event for a retired Polar plan must not switch off Stripe alerts.
    const [stripe] =
      yield* sql`SELECT 1 FROM billing.stripe_customer WHERE user_id=${event.externalId}`;

    if (stripe) return;

    const ambiguous =
      yield* sql`SELECT 1 FROM alerts.search_notification_intent WHERE user_id=${event.externalId}
      AND delivered_at IS NULL AND cancelled_at IS NULL AND (status<>'pending' OR attempts>0 OR claim_token IS NOT NULL) LIMIT 1`;

    if (ambiguous.length)
      return yield* conflict(
        "Reconcile in-flight notification deliveries before applying a fenced downgrade.",
      );
    yield* sql`UPDATE alerts.saved_search SET email_alerts_enabled=false,discord_alerts_enabled=false,
      email_alerts_paused_for_billing=false,discord_alerts_paused_for_billing=false,
      email_config_version=email_config_version+1,discord_config_version=discord_config_version+1,updated_at=clock_timestamp() WHERE user_id=${event.externalId}`;
    yield* sql`UPDATE alerts.search_notification_intent SET status='cancelled',cancelled_at=clock_timestamp(),
      claim_token=NULL,last_error='alert_entitlement_ended' WHERE user_id=${event.externalId}
      AND delivered_at IS NULL AND cancelled_at IS NULL`;
  }
});
