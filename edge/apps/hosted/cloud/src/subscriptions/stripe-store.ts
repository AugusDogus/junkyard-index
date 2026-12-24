import { createHash } from "node:crypto";
import { AuthPage } from "@junkyard-index/hosted-cloud-web/auth-page";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import {
  checkoutPrice,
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

      if (binding.overview === "active-full" && overview !== "active-full") {
        yield* sql`UPDATE alerts.saved_search SET email_alerts_enabled=false, discord_alerts_enabled=false,
        email_config_version=email_config_version+1, discord_config_version=discord_config_version+1,
        updated_at=clock_timestamp() WHERE user_id=${binding.user_id}`;

        yield* sql`UPDATE alerts.search_notification_intent SET status='cancelled',cancelled_at=clock_timestamp(),
        claim_token=NULL,last_error='alert_entitlement_ended' WHERE user_id=${binding.user_id}
        AND delivered_at IS NULL AND cancelled_at IS NULL`;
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
    readonly returnTo?: string | null | undefined;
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

  const validatedReturn = AuthPage.safeCheckoutReturn(options?.returnTo);

  const successUrl = validatedReturn
    ? "https://junkyardindex.com/api/dashboard/billing-return?returnTo=" +
      encodeURIComponent(validatedReturn)
    : "https://junkyardindex.com/api/dashboard/billing-return";

  const cancelParams = new URLSearchParams(plan);

  if (validatedReturn) cancelParams.set("returnTo", validatedReturn);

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
    success_url: successUrl,
    cancel_url: "https://junkyardindex.com/subscribe?" + cancelParams.toString(),
  });

  if (grantTrial) fields.set("subscription_data[trial_period_days]", String(FULL_TRIAL_DAYS));

  const session = yield* Schema.decodeUnknownEffect(
    Schema.Struct({
      url: Schema.String.check(Schema.isStartingWith("https://checkout.stripe.com/")),
    }),
  )(yield* stripeRequest(billing, "checkout/sessions", fields, claim.key));

  return session.url;
});
