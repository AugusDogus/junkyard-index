import { describe, expect, test } from "bun:test";
import { createHash, createHmac } from "node:crypto";
import { validateEvent } from "@polar-sh/sdk/webhooks";
import { Effect, Redacted } from "effect";
import { verifyPolarDelivery } from "./polar-shadow.ts";

const key = "whsec_test-only-UTF8-é";
const secret = Redacted.make(key);
const timestamp = "2026-11-30T12:34:56.123456Z";

const customer = {
  id: "customer",
  organization_id: "sandbox-org",
  external_id: "owner",
  type: "individual",
  email: "buyer@example.invalid",
  email_verified: true,
  name: null,
  created_at: timestamp,
  modified_at: null,
  metadata: {},
  billing_address: null,
  tax_id: null,
  deleted_at: null,
  avatar_url: "",
};

const product = {
  id: "full",
  organization_id: customer.organization_id,
  name: "Full",
  created_at: timestamp,
  modified_at: null,
  trial_interval: null,
  trial_interval_count: null,
  description: null,
  visibility: "public",
  recurring_interval: "month",
  recurring_interval_count: 1,
  is_recurring: true,
  is_archived: false,
  metadata: {},
  prices: [],
  benefits: [],
  medias: [],
  attached_custom_fields: [],
};

const subscription = {
  id: "subscription",
  product_id: product.id,
  customer_id: customer.id,
  customer,
  product,
  created_at: timestamp,
  modified_at: null,
  amount: 700,
  currency: "usd",
  status: "active",
  recurring_interval: "month",
  recurring_interval_count: 1,
  current_period_start: timestamp,
  current_period_end: timestamp,
  trial_start: null,
  trial_end: null,
  cancel_at_period_end: false,
  canceled_at: null,
  started_at: timestamp,
  ends_at: null,
  ended_at: null,
  discount_id: null,
  checkout_id: null,
  customer_cancellation_reason: null,
  customer_cancellation_comment: null,
  metadata: {},
  discount: null,
  prices: [],
  meters: [],
  pending_update: null,
};

const snapshot = {
  type: "customer.state_changed" as const,
  timestamp,
  data: {
    ...customer,
    active_subscriptions: [subscription],
    granted_benefits: [],
    active_meters: [],
  },
};

const created = { type: "subscription.created" as const, timestamp, data: subscription };

const bytes = (body: string) => new TextEncoder().encode(body).buffer;

function sign(body: string, seconds = Math.floor(Date.now() / 1000), id = "delivery") {
  const mac = createHmac("sha256", key).update(`${id}.${seconds}.${body}`).digest("base64");

  return {
    "webhook-id": id,
    "webhook-timestamp": String(seconds),
    "webhook-signature": "v1," + mac,
  };
}

const verify = (body: string, headers = sign(body)) =>
  Effect.runPromise(verifyPolarDelivery(bytes(body), headers, secret));

describe("shadow Polar deliveries", () => {
  test("production SDK accepts both signed fixtures; original bytes and event time reach replay", async () => {
    for (const fixture of [snapshot, created]) {
      const body = JSON.stringify(fixture, null, 2);
      const headers = sign(body);
      headers["webhook-signature"] = "v2,other v1,bad " + headers["webhook-signature"];

      expect(validateEvent(body, headers, key).type).toBe(fixture.type);
      expect(await verify(body, headers)).toEqual({
        organizationId: "sandbox-org",
        customerId: "customer",
        externalId: "owner",
        digest: createHash("sha256").update(body).digest("hex"),
        deliveryId: "delivery",
        occurredAt: timestamp,
        ...(fixture.type === "subscription.created"
          ? {
              type: fixture.type,
              subscriptionId: "subscription",
              checkoutId: null,
              productId: "full",
            }
          : { type: fixture.type, productIds: ["full"] }),
      });
    }
  });

  test("rejects tampering and both sides of the SDK's five-minute delivery window", async () => {
    const body = JSON.stringify(snapshot);
    const headers = sign(body);
    const now = Math.floor(Date.now() / 1000);

    for (const [wire, signed] of [
      [body + " ", headers],
      [body, { ...headers, "webhook-id": "changed" }],
      [body, { ...headers, "webhook-signature": "" }],
      [body, sign(body, now - 310)],
      [body, sign(body, now + 310)],
    ] as const) {
      expect(() => validateEvent(wire, signed, key)).toThrow();
      await expect(verify(wire, signed)).rejects.toHaveProperty("_tag", "InvalidPolarDelivery");
    }
  });

  test("Polar redelivery refreshes the signature while preserving the original event and digest", async () => {
    const historical = "2025-01-01T00:00:00.654321Z";
    const body = JSON.stringify({ ...snapshot, timestamp: historical });
    const expired = sign(body, Math.floor(Date.parse(historical) / 1000));
    const fresh = sign(body);
    expect(() => validateEvent(body, expired, key)).toThrow();
    await expect(verify(body, expired)).rejects.toHaveProperty("_tag", "InvalidPolarDelivery");
    expect(validateEvent(body, fresh, key).type).toBe(snapshot.type);
    const event = await verify(body, fresh);
    expect(event?.occurredAt).toBe(historical);
    expect(event?.digest).toBe(createHash("sha256").update(body).digest("hex"));
  });

  test("requires embedded account, product and organization to agree", async () => {
    for (const data of [
      { ...subscription, customer_id: "elsewhere" },
      { ...subscription, product_id: "another-product" },
      { ...subscription, product: { ...product, organization_id: "another-org" } },
    ]) {
      await expect(verify(JSON.stringify({ ...created, data }))).rejects.toHaveProperty(
        "_tag",
        "InvalidPolarDelivery",
      );
    }

    expect(
      await verify(
        JSON.stringify({
          ...created,
          data: { ...subscription, customer: { ...customer, external_id: null } },
        }),
      ),
    ).toBeNull();
  });

  test("a signed unrelated event has no ledger effect; malformed ownership, product or ordering input fails", async () => {
    expect(
      await verify(JSON.stringify({ type: "customer.updated", timestamp, data: customer })),
    ).toBeNull();

    for (const invalid of [
      { ...snapshot, timestamp: "2026-02-30T00:00:00Z" },
      { ...snapshot, timestamp: "2026-01-01T00:00:00.1234567Z" },
      { ...snapshot, data: { ...snapshot.data, external_id: "" } },
      { ...snapshot, data: { ...snapshot.data, active_subscriptions: [{}] } },
    ]) {
      await expect(verify(JSON.stringify(invalid))).rejects.toHaveProperty(
        "_tag",
        "InvalidPolarDelivery",
      );
    }
  });
});
