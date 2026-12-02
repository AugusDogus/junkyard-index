import { polarAdmissionDatabase } from "../test-support/polar-admission-database";
import { admitPolarEvent } from "./polar-admission";
import { claimPolarEffect, finishPolarEffect } from "./polar-admission-outbox";
import { describe, expect, test } from "bun:test";
import { createHash, createHmac } from "node:crypto";
import { createPlanTierService } from "./plan-tier-service";
import { receivePolarWebhook } from "./polar-ingress";
import { verifyIngress } from "./polar-ingress-wire";

const key = "whsec_test-only-UTF8-é";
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

const created = {
  type: "subscription.created" as const,
  timestamp,
  data: subscription,
};

function sign(
  body: string,
  seconds = Math.floor(Date.now() / 1000),
  id = "delivery",
) {
  const mac = createHmac("sha256", key)
    .update(`${id}.${seconds}.${body}`)
    .digest("base64");

  return {
    "webhook-id": id,
    "webhook-timestamp": String(seconds),
    "webhook-signature": "v1," + mac,
  };
}

const request = (body: string, headers = sign(body)) =>
  new Request("https://example.invalid/api/auth/polar/webhooks", {
    method: "POST",
    body,
    headers,
  });
type Receiver = Parameters<typeof receivePolarWebhook>[1];

function receiver(overrides: Partial<Receiver> = {}): Receiver {
  return {
    organizationId: customer.organization_id,
    secret: key,
    beginTierSnapshot: () => ({ remember() {}, [Symbol.dispose]() {} }),
    products: [{ productId: product.id, tier: "full" }],
    admit: async () => ({ status: "duplicate", effectDeliveryId: "canonical" }),
    claim: async () => ({ status: "confirmed" }),
    finish: async () => {
      throw Error("did not claim");
    },
    deliver: async () => {
      throw Error("did not claim");
    },
    ...overrides,
  };
}

describe("pinned Polar webhook", () => {
  test("refreshes the process tier cache only for a committed customer state before dispatch", async () => {
    const service = createPlanTierService({
      fetchCustomerState: async () => ({ activeSubscriptions: [] }),
      resolveTier: () => "free",
    });
    const deliver = (
      fixture: typeof snapshot | typeof created,
      admit: Receiver["admit"],
    ) =>
      receivePolarWebhook(
        request(JSON.stringify(fixture)),
        receiver({
          beginTierSnapshot: service.beginTierSnapshot,
          admit,
          claim: async () => ({ status: "busy" }),
        }),
      );
    for (const status of ["duplicate", "repeated", "stale"] as const) {
      await deliver(snapshot, async () => ({
        status,
        effectDeliveryId: "canonical",
      }));
      expect(await service.getPlanTier(customer.external_id)).toBe("free");
    }
    for (const status of [
      "inactive",
      "fenced",
      "pending",
      "conflict",
    ] as const) {
      await deliver(snapshot, async () => ({ status }));
      expect(await service.getPlanTier(customer.external_id)).toBe("free");
    }
    await deliver(snapshot, async () => {
      throw Error("transaction rejected");
    });
    await deliver(created, async () => ({
      status: "applied",
      effectDeliveryId: "sub",
    }));
    expect(await service.getPlanTier(customer.external_id)).toBe("free");

    const result = await deliver(snapshot, async () => ({
      status: "applied",
      effectDeliveryId: "state",
    }));
    expect(result.status).toBe(503);
    expect(await service.getPlanTier(customer.external_id)).toBe("full");
  });

  test("a delayed paid admission cannot supersede a newer committed downgrade", async () => {
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const service = createPlanTierService({
      fetchCustomerState: async () => ({ activeSubscriptions: [] }),
      resolveTier: () => "lite",
    });
    const data = receiver({
      beginTierSnapshot: service.beginTierSnapshot,
      admit: async (event) => {
        if (event.deliveryId === "paid") {
          entered.resolve();
          await resume.promise;
        }
        return { status: "applied", effectDeliveryId: event.deliveryId };
      },
    });
    const paid = JSON.stringify({
      ...snapshot,
      timestamp: "2026-11-30T13:34:56.123455+01:00",
    });
    const free = JSON.stringify({
      ...snapshot,
      data: { ...snapshot.data, active_subscriptions: [] },
    });
    const delayed = receivePolarWebhook(
      request(paid, sign(paid, undefined, "paid")),
      data,
    );
    await entered.promise;
    try {
      expect(
        (
          await receivePolarWebhook(
            request(free, sign(free, undefined, "free")),
            data,
          )
        ).status,
      ).toBe(200);
      expect(await service.getPlanTier(customer.external_id)).toBe("free");
    } finally {
      resume.resolve();
      await delayed;
    }
    expect(await service.getPlanTier(customer.external_id)).toBe("free");
  });

  test("validates signed bytes, nested subscription identity and exact event time", async () => {
    for (const fixture of [snapshot, created]) {
      const body = JSON.stringify(fixture, null, 2);
      const wire = await verifyIngress(request(body), key);
      expect(wire).toEqual({
        kind: "verified",
        event: {
          deliveryId: "delivery",
          digest: createHash("sha256").update(body).digest("hex"),
          occurredAt: timestamp,
          organizationId: customer.organization_id,
          customerId: customer.id,
          externalId: customer.external_id,
          ...(fixture.type === "subscription.created"
            ? {
                type: fixture.type,
                productId: product.id,
                subscriptionId: subscription.id,
                checkoutId: null,
              }
            : { type: fixture.type, productIds: [product.id] }),
        },
      });
    }
  });

  test("rejects old, future, tampered and malformed deliveries and excess timestamp precision", async () => {
    const body = JSON.stringify(snapshot);
    const now = Math.floor(Date.now() / 1000);
    const invalid = [
      request(body, sign(body, now - 310)),
      request(body, sign(body, now + 310)),
      request(body + " ", sign(body)),
      request("{}"),
      request(
        JSON.stringify({
          ...snapshot,
          timestamp: "2026-01-01T00:00:00.1234567Z",
        }),
      ),
      request(
        JSON.stringify({ ...snapshot, timestamp: "2026-02-30T00:00:00Z" }),
      ),
    ];
    for (const req of invalid)
      expect((await receivePolarWebhook(req, receiver())).status).toBe(400);
  });

  test("caps chunked bodies without content length", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(out) {
        out.enqueue(new Uint8Array(1024 * 1024));
        out.enqueue(new Uint8Array(1));
        out.close();
      },
    });
    const req = new Request("https://example.invalid", {
      method: "POST",
      headers: sign(""),
      body,
    });
    expect((await receivePolarWebhook(req, receiver())).status).toBe(413);
  });

  test("requires bound organization, product and customer; ignores unrelated signed events", async () => {
    const ingress = (fixture: unknown, config = receiver()) =>
      receivePolarWebhook(request(JSON.stringify(fixture)), config);
    expect(
      (await ingress(snapshot, receiver({ organizationId: "" }))).status,
    ).toBe(503);
    expect(
      (await ingress(snapshot, receiver({ organizationId: "other" }))).status,
    ).toBe(409);
    expect((await ingress(snapshot, receiver({ products: [] }))).status).toBe(
      409,
    );
    for (const data of [
      { ...subscription, customer_id: "other" },
      { ...subscription, product_id: "other" },
      { ...subscription, product: { ...product, organization_id: "other" } },
      { ...subscription, customer: { ...customer, external_id: null } },
    ])
      expect((await ingress({ ...created, data })).status).toBe(409);
    const unrelated = { type: "customer.updated", timestamp, data: customer };
    const response = await ingress(
      unrelated,
      receiver({
        admit: async () => {
          throw Error("unexpected admission");
        },
      }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ received: true });
  });

  test("distinguishes a conflicting delivery from an inactive or fenced generation", async () => {
    for (const status of ["conflict", "inactive", "fenced"] as const) {
      const response = await receivePolarWebhook(
        request(JSON.stringify(snapshot)),
        receiver({ admit: async () => ({ status }) }),
      );
      expect(response.status).toBe(status === "conflict" ? 409 : 503);
    }
  });

  test("resumes claims from the canonical delivery; a lost acknowledgement never sends twice", async () => {
    const sent: string[] = [];
    const settled = new Map<string, "confirmed" | "uncertain">();
    const data = receiver({
      admit: async () => ({
        status: "repeated",
        effectDeliveryId: "canonical",
      }),
      claim: async (delivery, kind) => {
        expect(delivery).toBe("canonical");
        const status = settled.get(kind);
        return status
          ? { status }
          : {
              status: "claimed",
              externalId: "owner",
              tier: "full",
              activeSubscriptionCount: 1,
              businessKey: "business",
            };
      },
      deliver: async ({ kind, token }) => {
        sent.push(kind);
        const status = kind === "conversion" ? "uncertain" : "confirmed";
        return {
          status,
          evidenceJson: token,
          evidenceSha256: createHash("sha256").update(token).digest("hex"),
        };
      },
      finish: async (delivery, kind, _token, result) => {
        expect(delivery).toBe("canonical");
        if (result.status === "disabled") return false;
        settled.set(kind, result.status);
        return true;
      },
    });
    const body = JSON.stringify(created);
    for (const id of ["delivery", "redelivery"]) {
      expect(
        (
          await receivePolarWebhook(
            request(body, sign(body, undefined, id)),
            data,
          )
        ).status,
      ).toBe(503);
    }
    expect(sent).toEqual(["subscription_created", "conversion"]);
  });
});

test("a signed first purchase binds the new account through Polar and admits the canonical effect once", async () => {
  await using f = await polarAdmissionDatabase();
  await f.client.execute("INSERT INTO user VALUES ('owner')");
  const stored = () =>
    f.client.execute(
      "SELECT customer_id,tier FROM polar_admission_customer WHERE user_id='owner'",
    );
  expect((await stored()).rows[0]).toMatchObject({
    customer_id: null,
    tier: "free",
  });
  const paid = {
    ...created,
    data: {
      ...subscription,
      product_id: "full-month",
      customer: { ...customer, organization_id: "org" },
      product: { ...product, id: "full-month", organization_id: "org" },
    },
  };
  const scope = {
    generation: "handoff-A",
    environment: "sandbox",
    organizationId: "org",
  } as const;
  const lookupIds: string[] = [];
  const dispatch: string[] = [];
  let confirmedId = "wrong";
  const data = receiver({
    organizationId: "org",
    products: [{ productId: "full-month", tier: "full" }],
    admit: (event, tier) =>
      admitPolarEvent(f.db, scope, event, tier, async (externalId) => {
        lookupIds.push(externalId);
        return {
          externalId,
          id: confirmedId,
          organizationId: "org",
          deletedAt: null,
        };
      }),
    claim: (id, kind, token) => claimPolarEffect(f.db, scope, id, kind, token),
    finish: (id, kind, token, status) =>
      finishPolarEffect(f.db, scope, id, kind, token, status),
    deliver: async (claim) => {
      dispatch.push(claim.kind);
      const evidenceJson = JSON.stringify([claim.kind, claim.token]);
      return {
        status: "confirmed",
        evidenceJson,
        evidenceSha256: createHash("sha256").update(evidenceJson).digest("hex"),
      };
    },
  });
  const body = JSON.stringify(paid);
  const deliver = (id: string) =>
    receivePolarWebhook(request(body, sign(body, undefined, id)), data);
  expect((await deliver("first")).status).toBe(409);
  expect((await stored()).rows[0]?.customer_id).toBeNull();
  expect(dispatch.length).toBe(0);
  confirmedId = customer.id;
  for (const id of ["first", "first", "new-delivery"])
    expect((await deliver(id)).status).toBe(200);
  expect(lookupIds).toEqual(["owner", "owner"]);
  expect(dispatch).toEqual(["subscription_created", "conversion"]);
  expect((await stored()).rows[0]?.customer_id).toBe(confirmedId);
});

test("a signed replay of a seeded subscription reserves its checkout against other subscriptions", async () => {
  await using f = await polarAdmissionDatabase();
  await f.client.execute(`INSERT INTO polar_admission_subscription VALUES
    ('seeded','u1','customer1','full-month',NULL),
    ('other-seeded','u1','customer1','full-month',NULL)`);
  await f.client.executeMultiple(`
    INSERT INTO billing_operation VALUES ('u2','checkout_open',NULL,0);
    INSERT INTO polar_admission_checkout VALUES ('u2','other-owner-checkout');
  `);
  const scope = {
    generation: "handoff-A",
    environment: "sandbox",
    organizationId: "org",
  } as const;
  const data = receiver({
    organizationId: "org",
    products: [{ productId: "full-month", tier: "full" }],
    admit: (event, tier) => admitPolarEvent(f.db, scope, event, tier),
    claim: (id, kind, token) => claimPolarEffect(f.db, scope, id, kind, token),
    finish: (id, kind, token, status) =>
      finishPolarEffect(f.db, scope, id, kind, token, status),
    deliver: async ({ kind, token }) => {
      const evidenceJson = JSON.stringify([kind, token]);
      return {
        status: "confirmed",
        evidenceJson,
        evidenceSha256: createHash("sha256").update(evidenceJson).digest("hex"),
      };
    },
  });
  const deliver = (
    id: string,
    subscriptionId: string,
    checkoutId = "shared-checkout",
  ) => {
    const body = JSON.stringify({
      ...created,
      data: {
        ...subscription,
        id: subscriptionId,
        checkout_id: checkoutId,
        customer_id: "customer1",
        product_id: "full-month",
        customer: {
          ...customer,
          id: "customer1",
          external_id: "u1",
          organization_id: "org",
        },
        product: { ...product, id: "full-month", organization_id: "org" },
      },
    });
    return receivePolarWebhook(request(body, sign(body, undefined, id)), data);
  };

  expect(
    (await deliver("wrong-owner", "seeded", "other-owner-checkout")).status,
  ).toBe(409);
  for (const id of ["first", "first", "alias"])
    expect((await deliver(id, "seeded")).status).toBe(200);
  expect((await deliver("collision", "new-subscription")).status).toBe(409);
  expect((await deliver("seeded-collision", "other-seeded")).status).toBe(409);
  expect(
    (
      await f.client.execute(
        "SELECT delivery_id,canonical_delivery_id FROM polar_admission_delivery ORDER BY delivery_id",
      )
    ).rows.map(({ delivery_id, canonical_delivery_id }) => ({
      delivery_id,
      canonical_delivery_id,
    })),
  ).toEqual([
    { delivery_id: "alias", canonical_delivery_id: "first" },
    { delivery_id: "first", canonical_delivery_id: "first" },
  ]);
  expect(
    (await f.client.execute("SELECT * FROM polar_admission_effect")).rows,
  ).toEqual([]);
});
