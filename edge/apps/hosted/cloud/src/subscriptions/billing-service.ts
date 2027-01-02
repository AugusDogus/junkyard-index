import { AuthPage } from "@junkyard-index/hosted-cloud-web/auth-page";
import { Config, Effect, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { emitOpsWebhook } from "../telemetry/ops-webhook.ts";
import { createBillingCheckout, createBillingPortal, polarOverview } from "./billing-overview.ts";
import { type StripeBilling, stripeRequest, stripeSettings, verifyStripeEvent } from "./stripe.ts";
import {
  startStripeCheckout,
  stripeCustomer,
  stripeHistory,
  syncStripeCustomer,
} from "./stripe-store.ts";

const isPreviewBillingOnly = Effect.gen(function* () {
  const production = yield* Config.Boolean("JUNKYARD_PRODUCTION_WRITES").pipe(
    Config.withDefault(false),
  );

  if (production) return false;

  return yield* Config.Boolean("JUNKYARD_PREVIEW_WRITES").pipe(Config.withDefault(false));
});

const PolarTierRow = Schema.Struct({
  tier: Schema.Literals(["free", "lite", "full"]),
});

const previewDbBillingOverview = (userId: string) =>
  Effect.gen(function* () {
    const customer = yield* stripeCustomer(userId);

    if (customer && customer.overview !== "none") return customer.overview;

    const sql = yield* SqlClient.SqlClient;

    const [polar] = yield* Schema.decodeUnknownEffect(Schema.Array(PolarTierRow))(
      yield* sql`SELECT tier FROM billing.polar_customer WHERE user_id = ${userId}`,
    );

    if (polar?.tier === "full") return "active-full" as const;

    if (polar?.tier === "lite") return "active-lite" as const;

    return "checkout-paused" as const;
  });

export const billingOverview = (userId: string) =>
  Effect.gen(function* () {
    if (yield* isPreviewBillingOnly) return yield* previewDbBillingOverview(userId);

    const customer = yield* stripeCustomer(userId);
    const polar = customer ? null : yield* polarOverview(userId);

    if (polar && polar !== "none") return polar;

    const billing = yield* stripeSettings;

    if (!billing) return customer ? ("unavailable" as const) : ("none" as const);

    if (customer && billing.live !== customer.live) return "unavailable" as const;

    const state = customer?.expired
      ? yield* syncStripeCustomer(billing, customer.customer_id)
      : (customer?.overview ?? "none");

    if (state !== "none") return state ?? "unavailable";

    return billing.checkout ? ("stripe-checkout" as const) : ("checkout-paused" as const);
  }).pipe(Effect.catch(() => Effect.succeed("unavailable" as const)));

export const fullTrialEligible = (userId: string) =>
  Effect.gen(function* () {
    if (yield* isPreviewBillingOnly) return null;

    const billing = yield* stripeSettings;

    if (!billing || !billing.checkout) return false;

    const sql = yield* SqlClient.SqlClient;

    const priorPolar = yield* sql`SELECT 1 FROM billing.polar_subscription
      WHERE user_id = ${userId} LIMIT 1`;

    if (priorPolar.length > 0) return false;

    const customer = yield* stripeCustomer(userId);

    if (!customer) return true;

    if (billing.live !== customer.live) return null;

    return !(yield* stripeHistory(billing, customer.customer_id)).prior;
  }).pipe(Effect.catch(() => Effect.succeed(null)));

export const checkout = Effect.fnUntraced(function* (
  user: { readonly id: string; readonly email: string },
  provider: "stripe" | "polar",
  plan: { readonly tier: "lite" | "full"; readonly interval: "monthly" | "annual" },
) {
  if (yield* isPreviewBillingOnly) return null;

  const billing = yield* stripeSettings;
  const customer = yield* stripeCustomer(user.id);

  if (!billing)
    return customer || provider !== "polar" ? null : yield* createBillingCheckout(user, plan);

  if (provider !== "stripe" || !billing.checkout) return null;

  if (!customer && (yield* polarOverview(user.id, { stripeLive: billing.live })) !== "none")
    return null;

  let priorSubscription = false;

  if (plan.tier === "full") {
    const sql = yield* SqlClient.SqlClient;

    const priorPolar = yield* sql`SELECT 1 FROM billing.polar_subscription
      WHERE user_id = ${user.id} LIMIT 1`;

    priorSubscription = priorPolar.length > 0;
  }

  return yield* startStripeCheckout(
    billing,
    user,
    plan,
    customer?.customer_id,
    AuthPage.termsVersion,
    { priorSubscription },
  );
});

export const portal = Effect.fnUntraced(function* (userId: string) {
  if (yield* isPreviewBillingOnly) return null;

  const customer = yield* stripeCustomer(userId);

  if (!customer) return yield* createBillingPortal(userId);

  const billing = yield* stripeSettings;

  if (!billing || billing.live !== customer.live) return null;

  const session = yield* Schema.decodeUnknownEffect(
    Schema.Struct({
      url: Schema.String.check(Schema.isStartingWith("https://billing.stripe.com/")),
    }),
  )(
    yield* stripeRequest(
      billing,
      "billing_portal/sessions",
      new URLSearchParams({
        configuration: billing.portalConfiguration,
        customer: customer.customer_id,
        return_url: "https://junkyardindex.com/settings/searches",
      }),
    ),
  );

  return session.url;
});

export const checkoutReturn = Effect.fnUntraced(function* (userId: string) {
  const customer = yield* stripeCustomer(userId);
  const billing = yield* stripeSettings;

  if (!customer || !billing || billing.live !== customer.live) return false;

  const overview = yield* syncStripeCustomer(billing, customer.customer_id);

  if (overview === "active-full" || overview === "active-lite") return true;

  if (overview !== "none") return false;

  // The webhook may have refused the trial before the buyer got back here.
  return yield* stripeHistory(billing, customer.customer_id).pipe(
    Effect.map(({ latestRefused }) => (latestRefused ? ("prepaid-refused" as const) : false)),
    Effect.catch(() =>
      Effect.logWarning("Could not check for a refused prepaid trial on checkout return").pipe(
        Effect.as(false as const),
      ),
    ),
  );
});

export const receiveStripeWebhook = Effect.fnUntraced(function* (
  body: ArrayBuffer,
  signature: string,
  options?: {
    readonly stripeTransport?: StripeBilling["transport"];
    readonly opsWebhookTransport?: typeof fetch;
  },
) {
  const loaded = yield* stripeSettings;

  if (!loaded) return 404;

  const billing = options?.stripeTransport
    ? { ...loaded, transport: options.stripeTransport }
    : loaded;

  const verified = yield* verifyStripeEvent(billing, new Uint8Array(body), signature).pipe(
    Effect.option,
  );

  if (Option.isNone(verified)) return 400;

  if (verified.value.syncCustomerId)
    yield* syncStripeCustomer(billing, verified.value.syncCustomerId);

  if (verified.value.alert)
    yield* emitOpsWebhook(verified.value.alert, options?.opsWebhookTransport);

  return 204;
});
