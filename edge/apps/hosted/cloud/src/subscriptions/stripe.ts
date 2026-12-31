import { plans, type Interval } from "@junkyard-index/marketing/pricing-plans";
import { Clock, Config, Effect, Match, Option, Redacted, Schema } from "effect";
import { createHmac, timingSafeEqual } from "node:crypto";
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
const SafeCustomerId = Schema.String.check(Schema.isPattern(/^cus_[a-zA-Z0-9_]{1,128}$/u));
const SafeCurrency = Schema.String.check(Schema.isPattern(/^[a-zA-Z]{3}$/u));

const ObjectIdField = Schema.Struct({ id: SafeToken });

const CustomerIdField = Schema.Struct({
  customer: Schema.Union([SafeCustomerId, Schema.Struct({ id: SafeCustomerId })]),
});

const AmountField = Schema.Struct({ amount: Schema.Int });
const AmountRefundedField = Schema.Struct({ amount_refunded: Schema.Int });
const AmountDueField = Schema.Struct({ amount_due: Schema.Int });
const AmountRemainingField = Schema.Struct({ amount_remaining: Schema.Int });
const TotalField = Schema.Struct({ total: Schema.Int });
const CurrencyField = Schema.Struct({ currency: SafeCurrency });
const StatusField = Schema.Struct({ status: SafeToken });
const RefundedField = Schema.Struct({ refunded: Schema.Boolean });
const ReasonField = Schema.Struct({ reason: SafeToken });
const FailureReasonField = Schema.Struct({ failure_reason: SafeToken });
const FailureCodeField = Schema.Struct({ failure_code: SafeToken });
const BillingReasonField = Schema.Struct({ billing_reason: SafeToken });
const FraudTypeField = Schema.Struct({ fraud_type: SafeToken });
const ActionableField = Schema.Struct({ actionable: Schema.Boolean });
const OutcomeReasonField = Schema.Struct({ outcome: Schema.Struct({ reason: SafeToken }) });

const BountyMetadataField = Schema.Struct({
  metadata: Schema.Struct({
    jyi_bounty_id: Schema.optionalKey(Schema.NullOr(Schema.NonEmptyString)),
    jyi_flow: Schema.optionalKey(Schema.NullOr(Schema.NonEmptyString)),
  }),
});

const TransferGroupField = Schema.Struct({ transfer_group: Schema.NonEmptyString });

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
  const head = amount ? `${prefix}: ${amount}` : prefix;

  const details = [
    input.objectId,
    ...(input.customerId ? [`customer ${input.customerId}`] : []),
    ...(input.status ? [`status ${input.status}`] : []),
    ...(input.reason ? [`reason ${input.reason}`] : []),
  ];

  return `${head} (${details.join(", ")})`;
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

  const event = yield* Schema.decodeUnknownEffect(
    Schema.fromJsonString(
      Schema.Struct({
        id: Schema.optionalKey(Schema.NonEmptyString),
        type: Schema.NonEmptyString,
        livemode: Schema.Boolean,
        account: Schema.optional(Schema.NonEmptyString),
        data: Schema.Struct({ object: Schema.Unknown }),
      }),
    ),
  )(new TextDecoder().decode(body));

  if (event.livemode !== billing.live || event.account)
    return yield* new StripeUnavailable({ operation: "verify event account and mode" });

  const alertType = Schema.decodeUnknownOption(StripeAlertEventType)(event.type);
  const rawObject = event.data.object;

  const alert: StripeAlertWebhookInput | null = Option.isSome(alertType)
    ? (() => {
        const eventType = alertType.value;

        const eventId = Option.getOrElse(
          Schema.decodeUnknownOption(SafeToken)(event.id),
          () => "unknown",
        );

        const objectId = Option.getOrElse(
          Option.map(Schema.decodeUnknownOption(ObjectIdField)(rawObject), (row) => row.id),
          () => "unknown",
        );

        const customerId = Option.getOrNull(
          Option.map(Schema.decodeUnknownOption(CustomerIdField)(rawObject), (row) =>
            Schema.is(SafeCustomerId)(row.customer) ? row.customer : row.customer.id,
          ),
        );

        const amount = Option.getOrNull(
          Option.map(Schema.decodeUnknownOption(AmountField)(rawObject), (row) => row.amount),
        );

        const amountRefunded = Option.getOrNull(
          Option.map(
            Schema.decodeUnknownOption(AmountRefundedField)(rawObject),
            (row) => row.amount_refunded,
          ),
        );

        const amountDue = Option.getOrNull(
          Option.map(
            Schema.decodeUnknownOption(AmountDueField)(rawObject),
            (row) => row.amount_due,
          ),
        );

        const amountRemaining = Option.getOrNull(
          Option.map(
            Schema.decodeUnknownOption(AmountRemainingField)(rawObject),
            (row) => row.amount_remaining,
          ),
        );

        const total = Option.getOrNull(
          Option.map(Schema.decodeUnknownOption(TotalField)(rawObject), (row) => row.total),
        );

        const currency = Option.getOrNull(
          Option.map(Schema.decodeUnknownOption(CurrencyField)(rawObject), (row) =>
            row.currency.toLowerCase(),
          ),
        );

        const rawStatus = Option.getOrNull(
          Option.map(Schema.decodeUnknownOption(StatusField)(rawObject), (row) => row.status),
        );

        const refunded = Option.getOrNull(
          Option.map(Schema.decodeUnknownOption(RefundedField)(rawObject), (row) => row.refunded),
        );

        const actionable = Option.getOrNull(
          Option.map(
            Schema.decodeUnknownOption(ActionableField)(rawObject),
            (row) => row.actionable,
          ),
        );

        const rawReason = Option.getOrNull(
          Option.map(Schema.decodeUnknownOption(ReasonField)(rawObject), (row) => row.reason),
        );

        const failureReason = Option.getOrNull(
          Option.map(
            Schema.decodeUnknownOption(FailureReasonField)(rawObject),
            (row) => row.failure_reason,
          ),
        );

        const failureCode = Option.getOrNull(
          Option.map(
            Schema.decodeUnknownOption(FailureCodeField)(rawObject),
            (row) => row.failure_code,
          ),
        );

        const outcomeReason = Option.getOrNull(
          Option.map(
            Schema.decodeUnknownOption(OutcomeReasonField)(rawObject),
            (row) => row.outcome.reason,
          ),
        );

        const billingReason = Option.getOrNull(
          Option.map(
            Schema.decodeUnknownOption(BillingReasonField)(rawObject),
            (row) => row.billing_reason,
          ),
        );

        const fraudType = Option.getOrNull(
          Option.map(
            Schema.decodeUnknownOption(FraudTypeField)(rawObject),
            (row) => row.fraud_type,
          ),
        );

        const refundedStatus =
          refunded === null ? null : refunded ? "refunded" : "partially_refunded";

        const actionableStatus =
          actionable === null ? null : actionable ? "actionable" : "not_actionable";

        const { amountCents, status, reason } = Match.value(eventType).pipe(
          Match.when("charge.refunded", () => ({
            amountCents: amountRefunded ?? amount,
            status: rawStatus ?? refundedStatus,
            reason: rawReason ?? (refunded === false ? "partial_refund" : null),
          })),
          Match.when("charge.refund.updated", () => ({
            amountCents: amount,
            status: rawStatus,
            reason: failureReason ?? rawReason,
          })),
          Match.when("refund.failed", () => ({
            amountCents: amount,
            status: rawStatus ?? "failed",
            reason: failureReason ?? rawReason,
          })),
          Match.when("invoice.payment_failed", () => ({
            amountCents: amountDue ?? amountRemaining ?? total,
            status: rawStatus,
            reason: billingReason ?? rawReason,
          })),
          Match.when("charge.failed", () => ({
            amountCents: amount,
            status: rawStatus ?? "failed",
            reason: failureCode ?? outcomeReason ?? rawReason,
          })),
          Match.when("radar.early_fraud_warning.created", () => ({
            amountCents: amount,
            status: rawStatus ?? actionableStatus,
            reason: fraudType ?? rawReason,
          })),
          Match.whenOr(
            "charge.dispute.created",
            "charge.dispute.updated",
            "charge.dispute.funds_withdrawn",
            "charge.dispute.closed",
            () => ({
              amountCents: amount,
              status: rawStatus,
              reason: rawReason,
            }),
          ),
          Match.exhaustive,
        );

        const bountyMetadata = Schema.decodeUnknownOption(BountyMetadataField)(rawObject);
        const transferGroup = Schema.decodeUnknownOption(TransferGroupField)(rawObject);

        const bountyEscrow =
          (Option.isSome(bountyMetadata) &&
            (Boolean(bountyMetadata.value.metadata.jyi_bounty_id) ||
              bountyMetadata.value.metadata.jyi_flow === "bounty_escrow")) ||
          (Option.isSome(transferGroup) &&
            transferGroup.value.transfer_group.startsWith("bounty_"));

        const key = eventId !== "unknown" ? eventId : `${eventType}:${objectId}`;

        return {
          event: "billing.stripe_alert",
          key,
          data: {
            summary: formatAlertSummary({
              eventType,
              objectId,
              customerId,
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
            amountCents,
            currency,
            status,
            reason,
          },
        } satisfies StripeAlertWebhookInput;
      })()
    : null;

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
