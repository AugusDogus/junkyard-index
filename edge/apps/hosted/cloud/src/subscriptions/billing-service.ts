import { AuthPage } from "@junkyard-index/hosted-cloud-web/auth-page";
import { Effect, Option, Schema } from "effect";
import { createBillingCheckout, createBillingPortal, polarOverview } from "./billing-overview.ts";
import { stripeRequest, stripeSettings, verifyStripeEvent } from "./stripe.ts";
import { startStripeCheckout, stripeCustomer, syncStripeCustomer } from "./stripe-store.ts";

export const billingOverview = (userId: string) =>
  Effect.gen(function* () {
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

export const checkout = Effect.fnUntraced(function* (
  user: { readonly id: string; readonly email: string },
  provider: "stripe" | "polar",
  plan: { readonly tier: "lite" | "full"; readonly interval: "monthly" | "annual" },
) {
  const billing = yield* stripeSettings;
  const customer = yield* stripeCustomer(user.id);

  if (!billing)
    return customer || provider !== "polar" ? null : yield* createBillingCheckout(user, plan);

  if (provider !== "stripe" || !billing.checkout) return null;

  if (!customer && (yield* polarOverview(user.id, { stripeLive: billing.live })) !== "none")
    return null;

  return yield* startStripeCheckout(
    billing,
    user,
    plan,
    customer?.customer_id,
    AuthPage.termsVersion,
  );
});

export const portal = Effect.fnUntraced(function* (userId: string) {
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

  return overview === "active-full" || overview === "active-lite";
});

export const receiveStripeWebhook = Effect.fnUntraced(function* (
  body: ArrayBuffer,
  signature: string,
) {
  const billing = yield* stripeSettings;

  if (!billing) return 404;

  const customer = yield* verifyStripeEvent(billing, new Uint8Array(body), signature).pipe(
    Effect.option,
  );

  if (Option.isNone(customer)) return 400;

  if (customer.value) yield* syncStripeCustomer(billing, customer.value);

  return 204;
});
