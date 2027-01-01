import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { savedSearchDiscordReady } from "../account/saved-searches/store.ts";
import {
  checkoutPrice,
  isFullPrice,
  type StripeBilling,
  stripeRequest,
  stripeSettings,
  stripeSnapshot,
  StripeUnavailable,
} from "./stripe.ts";

const Binding = Schema.Struct({
  customer_id: Schema.NonEmptyString,
  live: Schema.Boolean,
  overview: Schema.Literals(["active-full", "active-lite", "none", "needs_attention"]),
  expired: Schema.Boolean,
});

export const stripeCustomer = Effect.fnUntraced(function* (userId: string) {
  const sql = yield* SqlClient.SqlClient;

  const [customer] = yield* Schema.decodeUnknownEffect(Schema.Array(Binding))(
    yield* sql`SELECT customer_id, live, overview,
      coalesce(paid_until <= now(), false) AS expired
      FROM billing.stripe_customer WHERE user_id=${userId}`,
  );

  return customer;
});

const readStripeSnapshot = Effect.fnUntraced(function* (billing: StripeBilling, customer: string) {
  // The default list excludes cancelled subscriptions. Never act on a truncated list.
  const subscriptions = yield* Schema.decodeUnknownEffect(
    Schema.Struct({ has_more: Schema.Literal(false), data: Schema.Array(Schema.Unknown) }),
  )(
    yield* stripeRequest(
      billing,
      "subscriptions?" + new URLSearchParams({ customer, limit: "100" }),
    ),
  );

  return yield* stripeSnapshot(subscriptions.data, customer, billing.prices);
});

// With remember, the alerts that were on come back once a payment succeeds.
// Without it, any earlier memory is dropped too.
const stopAlerts = Effect.fnUntraced(function* (userId: string, remember: boolean) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`UPDATE alerts.saved_search SET
    email_alerts_paused_for_billing=${remember} AND (email_alerts_paused_for_billing OR email_alerts_enabled),
    discord_alerts_paused_for_billing=${remember} AND (discord_alerts_paused_for_billing OR discord_alerts_enabled),
    email_alerts_enabled=false, discord_alerts_enabled=false,
    email_config_version=email_config_version+email_alerts_enabled::int,
    discord_config_version=discord_config_version+discord_alerts_enabled::int,
    updated_at=clock_timestamp()
    WHERE user_id=${userId} AND (email_alerts_enabled OR discord_alerts_enabled
      OR (NOT ${remember} AND (email_alerts_paused_for_billing OR discord_alerts_paused_for_billing)))`;

  yield* sql`UPDATE alerts.search_notification_intent SET status='cancelled',cancelled_at=clock_timestamp(),
    claim_token=NULL,last_error='alert_entitlement_ended' WHERE user_id=${userId}
    AND delivered_at IS NULL AND cancelled_at IS NULL`;
});

// Restores each paused alert once. Starting from the current publication and
// time keeps cars that arrived during the pause out of the next alert.
const resumeAlerts = Effect.fnUntraced(function* (userId: string) {
  const sql = yield* SqlClient.SqlClient;

  const paused = yield* sql`SELECT 1 FROM alerts.saved_search WHERE user_id=${userId}
    AND (email_alerts_paused_for_billing OR discord_alerts_paused_for_billing) LIMIT 1`;

  if (paused.length === 0) return;

  const discord = sql`(discord_alerts_paused_for_billing AND ${yield* savedSearchDiscordReady(userId)})`;

  yield* sql`UPDATE alerts.saved_search SET
    email_alerts_enabled=email_alerts_enabled OR email_alerts_paused_for_billing,
    discord_alerts_enabled=discord_alerts_enabled OR ${discord},
    email_config_version=email_config_version+email_alerts_paused_for_billing::int,
    discord_config_version=discord_config_version+${discord}::int,
    email_start_sequence=CASE WHEN email_alerts_paused_for_billing
      THEN coalesce(alerts.current_publication_sequence(),0) ELSE email_start_sequence END,
    discord_start_sequence=CASE WHEN ${discord}
      THEN coalesce(alerts.current_publication_sequence(),0) ELSE discord_start_sequence END,
    last_checked_at=CASE WHEN email_alerts_paused_for_billing OR ${discord}
      THEN greatest(last_checked_at,clock_timestamp()) ELSE last_checked_at END,
    email_alerts_paused_for_billing=false, discord_alerts_paused_for_billing=false,
    updated_at=clock_timestamp()
    WHERE user_id=${userId} AND (email_alerts_paused_for_billing OR discord_alerts_paused_for_billing)`;
});

// Lock before contacting Stripe. A slower delivery cannot overwrite a newer
// read, and a failed refresh leaves the previous snapshot and preferences intact.
export const syncStripeCustomer = Effect.fnUntraced(function* (
  billing: StripeBilling,
  customerId: string,
) {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const [binding] = yield* sql<{ user_id: string; overview: string }>`
      SELECT user_id, overview FROM billing.stripe_customer
      WHERE customer_id=${customerId} AND live=${billing.live} FOR UPDATE`;

      if (!binding) return null;

      const snapshot = yield* readStripeSnapshot(billing, customerId);
      const { overview, subscription } = snapshot;

      const until =
        overview === "active-full" || overview === "active-lite"
          ? subscription.items.data[0].current_period_end
          : null;

      const digest = createHash("sha256")
        .update(JSON.stringify({ customerId, snapshot }))
        .digest("hex");

      yield* sql`UPDATE billing.stripe_customer SET overview=${overview},
      subscription=${subscription ? JSON.stringify(subscription) : null}::jsonb,
      paid_until=to_timestamp(${until}::double precision), digest=${digest}, synced_at=clock_timestamp(),
      checkout_price=CASE WHEN ${overview}='none' THEN checkout_price END,
      checkout_key=CASE WHEN ${overview}='none' THEN checkout_key END,
      checkout_expires_at=CASE WHEN ${overview}='none' THEN checkout_expires_at END
      WHERE customer_id=${customerId}`;

      if (overview === "active-full") {
        yield* resumeAlerts(binding.user_id);
      } else if (
        overview === "needs_attention" &&
        subscription.status === "past_due" &&
        isFullPrice(billing.prices, subscription.items.data[0].price.id)
      ) {
        yield* stopAlerts(binding.user_id, true);
      } else if (binding.overview === "active-full" || binding.overview === "needs_attention") {
        // Starting a first checkout also syncs as "none", but no plan ended then.
        yield* stopAlerts(binding.user_id, false);
      } else if (binding.overview === "none" && overview === "none") {
        // No plan to recover, so a leftover pause must not switch alerts on at a later checkout.
        yield* sql`UPDATE alerts.saved_search
          SET email_alerts_paused_for_billing=false, discord_alerts_paused_for_billing=false
          WHERE user_id=${binding.user_id}
            AND (email_alerts_paused_for_billing OR discord_alerts_paused_for_billing)`;
      }

      return overview;
    }),
  );
});

// Hold the binding lock through account deletion. A new checkout must either reserve
// its session first or lose the binding before it can contact Checkout.
export const stopStripeForDeletion = Effect.fnUntraced(function* (userId: string) {
  const sql = yield* SqlClient.SqlClient;

  const [binding] = yield* sql<{ customer_id: string; live: boolean; pending: boolean }>`
    SELECT customer_id, live, coalesce(checkout_expires_at > clock_timestamp(),false) AS pending
    FROM billing.stripe_customer WHERE user_id=${userId} FOR UPDATE`;

  if (!binding) return "ready" as const;

  if (binding.pending) return "pending" as const;
  const billing = yield* stripeSettings;

  if (!billing || billing.live !== binding.live)
    return yield* new StripeUnavailable({ operation: "verify account deletion environment" });

  const customer = binding.customer_id;

  const sessions = yield* Schema.decodeUnknownEffect(
    Schema.Struct({ data: Schema.Array(Schema.Unknown), has_more: Schema.Boolean }),
  )(
    yield* stripeRequest(
      billing,
      "checkout/sessions?" + new URLSearchParams({ customer, status: "open", limit: "1" }),
    ),
  );

  if (sessions.has_more || sessions.data.length) return "pending" as const;
  const { subscription } = yield* readStripeSnapshot(billing, customer);

  if (subscription) {
    yield* Schema.decodeUnknownEffect(
      Schema.Struct({
        id: Schema.Literal(subscription.id),
        customer: Schema.Literal(customer),
        status: Schema.Literal("canceled"),
      }),
    )(yield* stripeRequest(billing, "subscriptions/" + subscription.id, "DELETE"));
  }

  return "ready" as const;
});

const FULL_TRIAL_DAYS = 7;

export const hasPriorStripeSubscription = Effect.fnUntraced(function* (
  billing: StripeBilling,
  customer: string,
) {
  const history = yield* Schema.decodeUnknownEffect(
    Schema.Struct({ data: Schema.Array(Schema.Unknown) }),
  )(
    yield* stripeRequest(
      billing,
      "subscriptions?" + new URLSearchParams({ customer, status: "all", limit: "1" }),
    ),
  );

  return history.data.length > 0;
});

export const startStripeCheckout = Effect.fnUntraced(function* (
  billing: StripeBilling,
  user: { readonly id: string; readonly email: string },
  plan: { readonly tier: "lite" | "full"; readonly interval: "monthly" | "annual" },
  existingId: string | undefined,
  termsVersion: string,
  options?: {
    readonly priorSubscription?: boolean;
  },
) {
  const sql = yield* SqlClient.SqlClient;

  if (!billing.checkout) return null;

  const price = yield* checkoutPrice(billing, plan);

  if (!existingId) {
    const created = yield* Schema.decodeUnknownEffect(
      Schema.Struct({
        id: Schema.String.check(Schema.isPattern(/^cus_[a-zA-Z0-9]+$/u)),
        livemode: Schema.Literal(billing.live),
      }),
    )(
      yield* stripeRequest(
        billing,
        "customers",
        new URLSearchParams({
          email: user.email,
          "metadata[userId]": user.id,
        }),
        "junkyard-customer-" + user.id,
      ),
    );

    yield* sql`INSERT INTO billing.stripe_customer(user_id, customer_id, live)
      VALUES(${user.id},${created.id},${billing.live}) ON CONFLICT (user_id) DO NOTHING`;
  }

  const customer = yield* stripeCustomer(user.id);

  if (!customer || customer.live !== billing.live)
    return yield* new StripeUnavailable({ operation: "load bound customer" });

  const id = customer.customer_id;

  if ((yield* syncStripeCustomer(billing, id)) !== "none") return null;

  // Persist before calling Checkout. Concurrent attempts and ambiguous network
  // failures reuse the same key and expiry, even if the first response was lost.
  const [claim] = yield* sql<{ key: string; expires: number }>`
    UPDATE billing.stripe_customer SET
      checkout_price=${price},
      checkout_key=CASE WHEN checkout_expires_at > now() THEN checkout_key ELSE gen_random_uuid() END,
      checkout_expires_at=CASE WHEN checkout_expires_at > now() THEN checkout_expires_at
        ELSE date_trunc('second',now()) + interval '1 hour' END
    WHERE customer_id=${id} AND overview='none'
      AND (checkout_expires_at IS NULL OR checkout_expires_at <= now() OR checkout_price=${price})
    RETURNING checkout_key::text AS key, extract(epoch FROM checkout_expires_at)::int AS expires`;

  if (!claim) return null;

  const grantTrial =
    plan.tier === "full" &&
    !options?.priorSubscription &&
    !(yield* hasPriorStripeSubscription(billing, id));

  // Everything here must stay identical while the claim keeps its key, or Stripe
  // rejects the retry. The return path is remembered in a cookie instead.
  const fields = new URLSearchParams({
    customer: id,
    mode: "subscription",
    "line_items[0][price]": price,
    "line_items[0][quantity]": "1",
    expires_at: String(claim.expires),
    "allowed_payment_method_types[0]": "card",
    allow_promotion_codes: "true",
    "automatic_tax[enabled]": "true",
    "customer_update[address]": "auto",
    "metadata[terms_version]": termsVersion,
    "metadata[terms_accepted_at]": new Date((claim.expires - 3600) * 1000).toISOString(),
    success_url: "https://junkyardindex.com/api/dashboard/billing-return",
    cancel_url: "https://junkyardindex.com/subscribe?" + new URLSearchParams(plan),
  });

  if (grantTrial) fields.set("subscription_data[trial_period_days]", String(FULL_TRIAL_DAYS));

  const session = yield* Schema.decodeUnknownEffect(
    Schema.Struct({
      url: Schema.String.check(Schema.isStartingWith("https://checkout.stripe.com/")),
    }),
  )(yield* stripeRequest(billing, "checkout/sessions", fields, claim.key));

  return session.url;
});
