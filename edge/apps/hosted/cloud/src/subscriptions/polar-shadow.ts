import { createHash } from "node:crypto";
import { Config, Effect, Redacted, Schema } from "effect";
import { Webhook } from "standardwebhooks";
import type { PolarEvent } from "./polar-event.ts";

export const sandboxWebhookKey = "PARALLEL_POLAR_SANDBOX_WEBHOOK_SECRET";
export const sandboxWebhook = Config.option(Config.Redacted(sandboxWebhookKey));

class InvalidPolarDelivery extends Schema.TaggedError<InvalidPolarDelivery>()(
  "InvalidPolarDelivery",
  {},
) {}

const id = Schema.NonEmptyString;

// Keep the signed event time at Postgres precision. The delivery header changes on retry.
const eventTime = Schema.String.check(
  Schema.isPattern(
    /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6}0*)?(?:Z|[+-]\d{2}:\d{2})$/u,
  ),
  Schema.makeFilter((stamp) => {
    const day = new Date(stamp.slice(0, 10) + "T00:00:00Z");

    return (
      Number.isFinite(Date.parse(stamp)) && day.toISOString().slice(0, 10) === stamp.slice(0, 10)
    );
  }),
);

export const polarPayload = Schema.Struct({ type: id, timestamp: eventTime, data: Schema.Unknown });

const owner = Schema.Struct({ id, organization_id: id, external_id: Schema.NullOr(id) });

const state = Schema.Struct({
  ...owner.fields,
  active_subscriptions: Schema.Array(Schema.Struct({ product_id: id })),
});

const subscription = Schema.Struct({
  id,
  product_id: id,
  customer_id: id,
  checkout_id: Schema.NullOr(id),
  customer: owner,
  product: Schema.Struct({ id, organization_id: id }),
});

const signatureHeaders = Schema.Struct({
  "webhook-id": id,
  "webhook-signature": id,
  "webhook-timestamp": Schema.String.check(Schema.isPattern(/^[0-9]+$/u)),
});

export const verifyPolarDelivery = Effect.fnUntraced(function* (
  bytes: ArrayBuffer,
  headers: Readonly<Record<string, string>>,
  secret: Redacted.Redacted<string>,
): Effect.fn.Return<PolarEvent | null, InvalidPolarDelivery> {
  const signed = yield* Schema.decodeUnknownEffect(signatureHeaders)(headers).pipe(
    Effect.mapError(() => new InvalidPolarDelivery()),
  );

  const payload = yield* Effect.try({
    try: () => {
      const body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      // Polar's SDK base64-encodes the UTF-8 secret before constructing Standard Webhooks.
      const key = Buffer.from(Redacted.value(secret), "utf8").toString("base64");

      return new Webhook(key).verify(body, signed);
    },
    catch: () => new InvalidPolarDelivery(),
  });

  const delivery = yield* Schema.decodeUnknownEffect(polarPayload)(payload).pipe(
    Effect.mapError(() => new InvalidPolarDelivery()),
  );

  return yield* decodeAuthenticatedPolarPayload(delivery, {
    deliveryId: signed["webhook-id"],
    digest: createHash("sha256").update(new Uint8Array(bytes)).digest("hex"),
  });
});

// The webhook verifies the Polar signature. Offline settlement authenticates the
// original bytes against both the applied database receipt and a signed effect receipt.
export const decodeAuthenticatedPolarPayload = Effect.fnUntraced(function* (
  delivery: typeof polarPayload.Type,
  identity: Pick<PolarEvent, "deliveryId" | "digest">,
): Effect.fn.Return<PolarEvent | null, InvalidPolarDelivery> {
  const receipt = { ...identity, occurredAt: delivery.timestamp };

  if (delivery.type === "customer.state_changed") {
    const customer = yield* Schema.decodeUnknownEffect(state)(delivery.data).pipe(
      Effect.mapError(() => new InvalidPolarDelivery()),
    );

    if (customer.external_id === null) return null;

    return {
      ...receipt,
      type: delivery.type,
      organizationId: customer.organization_id,
      customerId: customer.id,
      externalId: customer.external_id,
      productIds: customer.active_subscriptions.map((item) => item.product_id),
    };
  }

  if (delivery.type !== "subscription.created") return null;

  const created = yield* Schema.decodeUnknownEffect(subscription)(delivery.data).pipe(
    Effect.mapError(() => new InvalidPolarDelivery()),
  );

  if (created.customer.external_id === null) return null;

  if (
    created.customer_id !== created.customer.id ||
    created.product_id !== created.product.id ||
    created.product.organization_id !== created.customer.organization_id
  )
    return yield* new InvalidPolarDelivery();

  return {
    ...receipt,
    type: delivery.type,
    organizationId: created.customer.organization_id,
    customerId: created.customer_id,
    externalId: created.customer.external_id,
    productId: created.product_id,
    subscriptionId: created.id,
    checkoutId: created.checkout_id,
  };
});
