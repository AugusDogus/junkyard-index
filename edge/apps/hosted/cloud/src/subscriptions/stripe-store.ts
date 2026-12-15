import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { type StripeBilling, stripeRequest, stripeSnapshot, StripeUnavailable } from "./stripe.ts";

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

      // Omit status to list all non-canceled subscriptions. A truncated
      // response cannot establish that there is only one chargeable plan.
      const subscriptions = yield* Schema.decodeUnknownEffect(
        Schema.Struct({
          has_more: Schema.Literal(false),
          data: Schema.Array(Schema.Unknown),
        }),
      )(
        yield* stripeRequest(
          billing,
          "subscriptions?" +
            new URLSearchParams({
              customer: customerId,
              limit: "100",
            }),
        ),
      );

      const snapshot = yield* stripeSnapshot(subscriptions.data, customerId, billing.prices);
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

export const startStripeCheckout = Effect.fnUntraced(function* (
  billing: StripeBilling,
  user: { readonly id: string; readonly email: string },
  plan: { readonly tier: "lite" | "full"; readonly interval: "monthly" | "annual" },
  existingId: string | undefined,
  termsVersion: string,
) {
  const sql = yield* SqlClient.SqlClient;

  if (!billing.checkout) return null;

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

  const annual = plan.interval === "annual";
  const prices = billing.prices;

  const price =
    plan.tier === "lite"
      ? annual
        ? prices.liteAnnual
        : prices.liteMonthly
      : annual
        ? prices.fullAnnual
        : prices.fullMonthly;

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

  const session = yield* Schema.decodeUnknownEffect(
    Schema.Struct({
      url: Schema.String.check(Schema.isStartingWith("https://checkout.stripe.com/")),
    }),
  )(
    yield* stripeRequest(
      billing,
      "checkout/sessions",
      new URLSearchParams({
        customer: id,
        mode: "subscription",
        "line_items[0][price]": price,
        "line_items[0][quantity]": "1",
        expires_at: String(claim.expires),
        "allowed_payment_method_types[0]": "card",
        "automatic_tax[enabled]": "true",
        "customer_update[address]": "auto",
        "metadata[terms_version]": termsVersion,
        "metadata[terms_accepted_at]": new Date((claim.expires - 3600) * 1000).toISOString(),
        success_url: "https://junkyardindex.com/api/dashboard/billing-return",
        cancel_url: "https://junkyardindex.com/subscribe?" + new URLSearchParams(plan),
      }),
      claim.key,
    ),
  );

  return session.url;
});
