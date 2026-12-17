import { plans, type Interval } from "@junkyard-index/marketing/pricing-plans";
import { Clock, Config, Effect, Option, Redacted, Schema } from "effect";
import { createHmac, timingSafeEqual } from "node:crypto";

export const stripeKey = "JUNKYARD_STRIPE_BILLING";
export const stripeSecret = Config.option(Config.Redacted(stripeKey));

const price = Schema.String.check(Schema.isPattern(/^price_[a-zA-Z0-9]+$/u));

const Prices = Schema.Struct({
  liteMonthly: price,
  liteAnnual: price,
  fullMonthly: price,
  fullAnnual: price,
});

const Settings = Schema.Struct({
  secretKey: Schema.String.check(Schema.isPattern(/^(?:[sr]k_(?:test|live)|rkcs_test)_.+$/u)),
  webhookSecret: Schema.String.check(Schema.isPattern(/^whsec_.+$/u)),
  portalConfiguration: Schema.String.check(Schema.isPattern(/^bpc_[a-zA-Z0-9]+$/u)),
  checkout: Schema.Boolean,
  prices: Prices,
});

export class StripeUnavailable extends Schema.TaggedError<StripeUnavailable>()(
  "StripeUnavailable",
  {
    operation: Schema.String,
  },
) {}

export const stripeSettings = Effect.gen(function* () {
  const secret = yield* stripeSecret;

  if (Option.isNone(secret)) return null;

  const settings = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Settings))(
    Redacted.value(secret.value),
  ).pipe(Effect.mapError(() => new StripeUnavailable({ operation: "decode configuration" })));

  if (new Set(Object.values(settings.prices)).size !== 4)
    return yield* new StripeUnavailable({ operation: "check distinct prices" });

  const live = /^[sr]k_live_/u.test(settings.secretKey);

  const production = yield* Config.Boolean("JUNKYARD_PRODUCTION_WRITES").pipe(
    Config.withDefault(false),
  );

  if (live !== production)
    return yield* new StripeUnavailable({ operation: "match Stripe and Worker environments" });

  return {
    token: Redacted.make(settings.secretKey),
    transport: (url: URL, init: RequestInit) => fetch(url, init),
    live,
    webhookSecret: Redacted.make(settings.webhookSecret),
    portalConfiguration: settings.portalConfiguration,
    checkout: settings.checkout,
    prices: settings.prices,
  };
});

export type StripeBilling = NonNullable<Effect.Success<typeof stripeSettings>>;

export const stripeRequest = (
  billing: StripeBilling,
  path: string,
  fields?: URLSearchParams | "DELETE",
  key?: string,
) =>
  Effect.tryPromise({
    try: async (signal) => {
      const response = await billing.transport(new URL("https://api.stripe.com/v1/" + path), {
        method: fields === "DELETE" ? "DELETE" : fields ? "POST" : "GET",
        headers: {
          authorization: "Bearer " + Redacted.value(billing.token),
          "stripe-version": "2026-11-18.endive",
          ...(key ? { "idempotency-key": key } : undefined),
        },
        body: fields instanceof URLSearchParams ? fields : null,
        redirect: "manual",
        signal,
      });

      if (!response.ok) throw new Error("Stripe returned HTTP " + response.status);

      return response.json();
    },
    catch: () => new StripeUnavailable({ operation: path.split("?")[0] ?? "request" }),
  }).pipe(Effect.timeout("5 seconds"));

// IDs alone cannot distinguish a valid price accidentally assigned to the wrong plan.
export const checkoutPrice = Effect.fnUntraced(function* (
  billing: StripeBilling,
  plan: { readonly tier: "lite" | "full"; readonly interval: Interval },
) {
  const annual = plan.interval === "annual";
  const prices = billing.prices;

  const id =
    plan.tier === "lite"
      ? annual
        ? prices.liteAnnual
        : prices.liteMonthly
      : annual
        ? prices.fullAnnual
        : prices.fullMonthly;

  const cents = plans[plan.tier][plan.interval] * 100;

  const expected = Schema.Struct({
    id: Schema.Literal(id),
    active: Schema.Literal(true),
    livemode: Schema.Literal(billing.live),
    currency: Schema.Literal("usd"),
    billing_scheme: Schema.Literal("per_unit"),
    unit_amount: Schema.Literal(cents),
    unit_amount_decimal: Schema.NumberFromString.check(
      Schema.makeFilter((value) => value === cents),
    ),
    tax_behavior: Schema.Literal("exclusive"),
    transform_quantity: Schema.Null,
    recurring: Schema.Struct({
      interval: Schema.Literal(annual ? "year" : "month"),
      interval_count: Schema.Literal(1),
      usage_type: Schema.Literal("licensed"),
    }),
  });

  yield* Schema.decodeUnknownEffect(expected)(yield* stripeRequest(billing, "prices/" + id)).pipe(
    Effect.mapError(() => new StripeUnavailable({ operation: "verify checkout price" })),
  );

  return id;
});

const Subscription = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^sub_[a-zA-Z0-9]+$/u)),
  customer: Schema.NonEmptyString,
  status: Schema.Literals([
    "active",
    "trialing",
    "incomplete",
    "past_due",
    "paused",
    "unpaid",
    "canceled",
    "incomplete_expired",
  ]),
  cancel_at_period_end: Schema.Boolean,
  items: Schema.Struct({
    has_more: Schema.Literal(false),
    data: Schema.Tuple([
      Schema.Struct({
        price: Schema.Struct({ id: Schema.NonEmptyString }),
        current_period_end: Schema.Natural,
      }),
    ]),
  }),
});

export const stripeSnapshot = Effect.fnUntraced(function* (
  rows: readonly unknown[],
  customerId: string,
  prices: typeof Prices.Type,
) {
  const subscriptions = yield* Schema.decodeUnknownEffect(Schema.Array(Subscription))(rows);

  const current = subscriptions.filter(
    (s) => s.status !== "canceled" && s.status !== "incomplete_expired",
  );

  const [subscription] = current;

  if (!subscription) return { overview: "none", subscription: null } as const;

  if (current.length !== 1 || subscription.customer !== customerId)
    return yield* new StripeUnavailable({ operation: "verify subscription ownership and count" });

  const priceId = subscription.items.data[0].price.id;

  if (!Object.values(prices).includes(priceId))
    return yield* new StripeUnavailable({ operation: "match subscription price" });

  const paid = subscription.status === "active" || subscription.status === "trialing";

  if (
    paid &&
    subscription.items.data[0].current_period_end * 1000 <= (yield* Clock.currentTimeMillis)
  )
    return yield* new StripeUnavailable({ operation: "confirm renewal" });

  return {
    overview: !paid
      ? "needs_attention"
      : priceId === prices.fullMonthly || priceId === prices.fullAnnual
        ? "active-full"
        : "active-lite",
    subscription,
  } as const;
});

export const verifyStripeEvent = Effect.fnUntraced(function* (
  billing: StripeBilling,
  body: Uint8Array,
  signature: string,
) {
  const fields = signature.split(",").map((field) => field.trim());
  const timestamp = fields.find((field) => /^t=\d+$/u.test(field))?.slice(2);
  const now = yield* Clock.currentTimeMillis;

  if (!timestamp || Math.abs(now / 1000 - Number(timestamp)) > 300)
    return yield* new StripeUnavailable({ operation: "verify webhook timestamp" });

  const expected = createHmac("sha256", Redacted.value(billing.webhookSecret))
    .update(timestamp + ".")
    .update(body)
    .digest();

  if (
    !fields.some(
      (field) =>
        /^v1=[a-f0-9]{64}$/u.test(field) &&
        timingSafeEqual(expected, Buffer.from(field.slice(3), "hex")),
    )
  )
    return yield* new StripeUnavailable({ operation: "verify webhook signature" });

  const event = yield* Schema.decodeUnknownEffect(
    Schema.fromJsonString(
      Schema.Struct({
        type: Schema.NonEmptyString,
        livemode: Schema.Boolean,
        account: Schema.optional(Schema.NonEmptyString),
        data: Schema.Struct({ object: Schema.Unknown }),
      }),
    ),
  )(new TextDecoder().decode(body));

  if (event.livemode !== billing.live || event.account)
    return yield* new StripeUnavailable({ operation: "verify event account and mode" });

  if (
    !event.type.startsWith("customer.subscription.") &&
    !event.type.startsWith("invoice.") &&
    event.type !== "checkout.session.completed"
  )
    return null;

  const data = yield* Schema.decodeUnknownEffect(
    Schema.Struct({
      customer: Schema.NullOr(Schema.NonEmptyString),
    }),
  )(event.data.object);

  return data.customer;
});
