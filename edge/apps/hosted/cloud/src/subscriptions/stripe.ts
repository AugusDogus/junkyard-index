import { plans, type Interval } from "@junkyard-index/marketing/pricing-plans";
import { Cause, Clock, Config, Effect, Match, Option, Predicate, Redacted, Schema } from "effect";
import { createHmac, timingSafeEqual } from "node:crypto";
import {
  cancelStripeResponseBody,
  STRIPE_API_BASE,
  STRIPE_API_VERSION,
  stripeGet,
  StripeGetTimeoutError,
} from "../infrastructure/stripe-get.ts";
import type { OpsWebhookInput } from "../telemetry/ops-webhook.ts";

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
    // Set only when Stripe answered with an error.
    httpStatus: Schema.optionalKey(Schema.Int),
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
) => {
  const operation = path.split("?")[0] ?? "request";

  if (fields === undefined) {
    return Effect.tryPromise({
      try: async (signal) => {
        const result = await stripeGet({
          transport: billing.transport,
          token: billing.token,
          path,
          signal,
          attemptTimeoutMs: 5_000,
          maxTimeoutAttempts: 2,
        });

        if (!result.ok) {
          throw new StripeUnavailable({ operation, httpStatus: result.status });
        }

        return JSON.parse(result.text);
      },
      catch: (error) =>
        error instanceof StripeUnavailable
          ? error
          : error instanceof StripeGetTimeoutError
            ? new Cause.TimeoutError(error.message)
            : new StripeUnavailable({ operation }),
    }).pipe(Effect.timeout("11 seconds"));
  }

  return Effect.tryPromise({
    try: async (signal) => {
      const response = await billing.transport(new URL(STRIPE_API_BASE + path), {
        method: fields === "DELETE" ? "DELETE" : "POST",
        headers: {
          authorization: "Bearer " + Redacted.value(billing.token),
          "stripe-version": STRIPE_API_VERSION,
          ...(key ? { "idempotency-key": key } : undefined),
        },
        body: fields instanceof URLSearchParams ? fields : null,
        redirect: "manual",
        signal,
      });

      if (!response.ok) {
        await cancelStripeResponseBody(response);

        throw new StripeUnavailable({ operation, httpStatus: response.status });
      }

      return response.json();
    },
    catch: (error) =>
      error instanceof StripeUnavailable ? error : new StripeUnavailable({ operation }),
  }).pipe(Effect.timeout("5 seconds"));
};

// Timeouts, network failures, rate limits and Stripe's own errors. A refusal such as a 403 stays a refusal.
export const isTransientStripeError = (
  error: StripeUnavailable | Cause.TimeoutError | Schema.SchemaError,
) =>
  Predicate.isTagged(error, "TimeoutError") ||
  (error instanceof StripeUnavailable &&
    (error.httpStatus === undefined || error.httpStatus === 429 || error.httpStatus >= 500));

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

export const isFullPrice = (prices: typeof Prices.Type, id: string) =>
  id === prices.fullMonthly || id === prices.fullAnnual;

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
      : isFullPrice(prices, priceId)
        ? "active-full"
        : "active-lite",
    subscription,
  } as const;
});

type StripeAlertWebhookInput = Extract<OpsWebhookInput, { readonly event: "billing.stripe_alert" }>;

const StripeAlertEventType = Schema.Literals([
  "charge.dispute.created",
  "charge.dispute.updated",
  "charge.dispute.funds_withdrawn",
  "charge.dispute.closed",
  "charge.refunded",
  "charge.refund.updated",
  "refund.failed",
  "invoice.payment_failed",
  "charge.failed",
  "radar.early_fraud_warning.created",
]);

type StripeAlertType = typeof StripeAlertEventType.Type;

const SafeToken = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_.-]{1,128}$/u));
const SafeCurrency = Schema.String.check(Schema.isPattern(/^[a-zA-Z]{3}$/u));
const SafeCustomerId = Schema.String.check(Schema.isPattern(/^cus_[a-zA-Z0-9_]{1,128}$/u));
const SafeChargeId = Schema.String.check(Schema.isPattern(/^(?:ch|py)_[a-zA-Z0-9_]{1,128}$/u));
const SafePaymentIntentId = Schema.String.check(Schema.isPattern(/^pi_[a-zA-Z0-9_]{1,128}$/u));

const tolerant = <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S) =>
  Schema.NullOr(schema).pipe(
    Schema.catchDecoding(() => Effect.succeed(Option.some(null))),
    Schema.optionalKey,
  );

const expandedId = (schema: Schema.Codec<string>) =>
  Schema.Union([schema, Schema.Struct({ id: schema })]);

const unwrapId = (value: string | { readonly id: string } | null | undefined): string | null =>
  value == null ? null : Schema.is(Schema.String)(value) ? value : value.id;

const StripeAlertObject = Schema.Struct({
  id: tolerant(SafeToken),
  customer: tolerant(expandedId(SafeCustomerId)),
  charge: tolerant(expandedId(SafeChargeId)),
  payment_intent: tolerant(expandedId(SafePaymentIntentId)),
  amount: tolerant(Schema.Int),
  amount_refunded: tolerant(Schema.Int),
  amount_due: tolerant(Schema.Int),
  amount_remaining: tolerant(Schema.Int),
  total: tolerant(Schema.Int),
  currency: tolerant(SafeCurrency),
  status: tolerant(SafeToken),
  refunded: tolerant(Schema.Boolean),
  actionable: tolerant(Schema.Boolean),
  reason: tolerant(SafeToken),
  failure_reason: tolerant(SafeToken),
  failure_code: tolerant(SafeToken),
  billing_reason: tolerant(SafeToken),
  fraud_type: tolerant(SafeToken),
  outcome: tolerant(Schema.Struct({ reason: tolerant(SafeToken) })),
  metadata: tolerant(Schema.Struct({ jyi_bounty_id: tolerant(SafeToken) })),
  transfer_group: tolerant(SafeToken),
});

const StripeEventEnvelope = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.optionalKey(Schema.NonEmptyString),
    type: Schema.NonEmptyString,
    livemode: Schema.Boolean,
    account: Schema.optional(Schema.NonEmptyString),
    data: Schema.Struct({ object: Schema.Unknown }),
  }),
);

type StripeEvent = typeof StripeEventEnvelope.Type;

const ALERT_LABELS: Record<StripeAlertType, string> = {
  "charge.dispute.created": "Stripe dispute created",
  "charge.dispute.updated": "Stripe dispute updated",
  "charge.dispute.funds_withdrawn": "Stripe dispute funds withdrawn",
  "charge.dispute.closed": "Stripe dispute closed",
  "charge.refunded": "Stripe charge refunded",
  "charge.refund.updated": "Stripe refund updated",
  "refund.failed": "Stripe refund failed",
  "invoice.payment_failed": "Stripe invoice payment failed",
  "charge.failed": "Stripe charge failed",
  "radar.early_fraud_warning.created": "Stripe early fraud warning",
};

const formatAlertAmount = (amountCents: number | null, currency: string | null): string | null => {
  if (amountCents === null) return null;

  if (currency === "usd") return `$${(amountCents / 100).toFixed(2)}`;

  if (currency !== null) return `${(amountCents / 100).toFixed(2)} ${currency.toUpperCase()}`;

  return `${amountCents} minor`;
};

const formatAlertSummary = (input: {
  readonly eventType: StripeAlertType;
  readonly objectId: string;
  readonly customerId: string | null;
  readonly chargeId: string | null;
  readonly paymentIntentId: string | null;
  readonly amountCents: number | null;
  readonly currency: string | null;
  readonly status: string | null;
  readonly reason: string | null;
  readonly bountyEscrow: boolean;
}): string => {
  const prefix = input.bountyEscrow
    ? `${ALERT_LABELS[input.eventType]} [bounty]`
    : ALERT_LABELS[input.eventType];

  const amount = formatAlertAmount(input.amountCents, input.currency);

  const amountLabel =
    amount && input.eventType === "charge.refunded" ? `${amount} total refunded` : amount;

  const head = amountLabel ? `${prefix}: ${amountLabel}` : prefix;

  const details = [
    input.objectId,
    ...(input.chargeId && input.chargeId !== input.objectId ? [`charge ${input.chargeId}`] : []),
    ...(input.paymentIntentId ? [`payment_intent ${input.paymentIntentId}`] : []),
    ...(input.customerId ? [`customer ${input.customerId}`] : []),
    ...(input.status ? [`status ${input.status}`] : []),
    ...(input.reason ? [`reason ${input.reason}`] : []),
  ];

  return `${head} (${details.join(", ")})`;
};

const stripeAlert = (event: StripeEvent): StripeAlertWebhookInput | null => {
  const parsedType = Schema.decodeUnknownOption(StripeAlertEventType)(event.type);

  if (Option.isNone(parsedType)) return null;

  const eventType = parsedType.value;
  const obj = Option.getOrNull(Schema.decodeUnknownOption(StripeAlertObject)(event.data.object));

  const eventId = Option.getOrElse(
    Schema.decodeUnknownOption(SafeToken)(event.id),
    () => "unknown",
  );

  const objectId = obj?.id ?? "unknown";
  const customerId = unwrapId(obj?.customer);
  const chargeId = unwrapId(obj?.charge);
  const paymentIntentId = unwrapId(obj?.payment_intent);
  const currency = obj?.currency?.toLowerCase() ?? null;
  const rawStatus = obj?.status ?? null;
  const rawReason = obj?.reason ?? null;
  const refunded = obj?.refunded ?? null;
  const actionable = obj?.actionable ?? null;

  const { amountCents, status, reason } = Match.value(eventType).pipe(
    Match.when("charge.refunded", () => ({
      amountCents: obj?.amount_refunded ?? null,
      status:
        rawStatus ?? (refunded === null ? null : refunded ? "refunded" : "partially_refunded"),
      reason: rawReason ?? (refunded === false ? "partial_refund" : null),
    })),
    Match.when("charge.refund.updated", () => ({
      amountCents: obj?.amount ?? null,
      status: rawStatus,
      reason: obj?.failure_reason ?? rawReason,
    })),
    Match.when("refund.failed", () => ({
      amountCents: obj?.amount ?? null,
      status: rawStatus ?? "failed",
      reason: obj?.failure_reason ?? rawReason,
    })),
    Match.when("invoice.payment_failed", () => ({
      amountCents: obj?.amount_due ?? obj?.amount_remaining ?? obj?.total ?? null,
      status: rawStatus,
      reason: obj?.billing_reason ?? rawReason,
    })),
    Match.when("charge.failed", () => ({
      amountCents: obj?.amount ?? null,
      status: rawStatus ?? "failed",
      reason: obj?.failure_code ?? obj?.outcome?.reason ?? rawReason,
    })),
    Match.when("radar.early_fraud_warning.created", () => ({
      amountCents: obj?.amount ?? null,
      status:
        rawStatus ?? (actionable === null ? null : actionable ? "actionable" : "not_actionable"),
      reason: obj?.fraud_type ?? rawReason,
    })),
    Match.whenOr(
      "charge.dispute.created",
      "charge.dispute.updated",
      "charge.dispute.funds_withdrawn",
      "charge.dispute.closed",
      () => ({
        amountCents: obj?.amount ?? null,
        status: rawStatus,
        reason: rawReason,
      }),
    ),
    Match.exhaustive,
  );

  const bountyEscrow =
    Boolean(obj?.metadata?.jyi_bounty_id) || (obj?.transfer_group?.startsWith("bounty_") ?? false);

  return {
    event: "billing.stripe_alert",
    key: eventId !== "unknown" ? eventId : `${eventType}:${objectId}`,
    data: {
      summary: formatAlertSummary({
        eventType,
        objectId,
        customerId,
        chargeId,
        paymentIntentId,
        amountCents,
        currency,
        status,
        reason,
        bountyEscrow,
      }),
      eventId,
      eventType,
      objectId,
      customerId,
      chargeId,
      paymentIntentId,
      amountCents,
      currency,
      status,
      reason,
    },
  };
};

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

  const event = yield* Schema.decodeUnknownEffect(StripeEventEnvelope)(
    new TextDecoder().decode(body),
  );

  if (event.livemode !== billing.live || event.account)
    return yield* new StripeUnavailable({ operation: "verify event account and mode" });

  const alert = stripeAlert(event);

  const syncsCustomer =
    event.type.startsWith("customer.subscription.") ||
    event.type.startsWith("invoice.") ||
    event.type === "checkout.session.completed";

  if (!syncsCustomer) return { syncCustomerId: null, alert };

  const data = yield* Schema.decodeUnknownEffect(
    Schema.Struct({
      customer: Schema.NullOr(Schema.NonEmptyString),
    }),
  )(event.data.object);

  return { syncCustomerId: data.customer, alert };
});
