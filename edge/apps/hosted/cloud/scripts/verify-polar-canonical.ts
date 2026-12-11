import assert from "node:assert/strict";
import { Effect, Result } from "effect";
import { SqlClient } from "effect/sql";
import { applyPolarEvent } from "../src/subscriptions/polar-apply.ts";
import type { PolarEvent } from "../src/subscriptions/polar-event.ts";
import { createHash } from "node:crypto";

const customer = "canonical-customer";
const owner = "canonical-owner";
const organizationId = "fixture-org";

const scope = { customerId: customer, externalId: owner, organizationId };

function state(id: string, seconds: string, productIds: readonly string[]): PolarEvent {
  return {
    ...scope,
    type: "customer.state_changed",
    occurredAt: "2026-11-30T01:00:" + seconds + "Z",
    deliveryId: id,
    digest: createHash("sha256").update(id).digest("hex"),
    productIds,
  };
}

function created(id: string, sub: string, checkoutId: string | null): PolarEvent {
  return {
    ...scope,
    type: "subscription.created",
    occurredAt: "2026-11-30T01:01:00Z",
    deliveryId: id,
    digest: createHash("sha256").update(id).digest("hex"),
    subscriptionId: sub,
    checkoutId,
    productId: "A",
  };
}

export const verifyCandidateCanonical = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO auth."user"(id,name,email) VALUES(${owner},'Fixture','canonical@example.invalid')`;
  yield* sql`INSERT INTO billing.polar_customer(user_id,customer_id,tier) VALUES(${owner},${customer},'free')`;
  assert.equal(yield* applyPolarEvent(state("first-muted", "30.123456", ["C", "D"])), "applied");
  assert.equal(yield* applyPolarEvent(state("newer-full", "40.000", ["A"])), "applied");
  const alias = state("muted-again", "30.123456", ["D", "C"]);
  assert.equal(
    yield* applyPolarEvent({ ...alias, occurredAt: "2026-11-29T20:00:30.123456-05:00" }),
    "repeated",
  );
  assert(
    Result.isFailure(
      yield* Effect.result(applyPolarEvent(state("changed-membership", "30.123456", ["D", "D"]))),
    ),
  );
  assert.equal(yield* applyPolarEvent(state("first-stale", "20.000", ["A"])), "stale");
  assert.equal(yield* applyPolarEvent(state("stale-again", "20.000", ["A"])), "repeated");
  assert.equal(yield* applyPolarEvent(created("new-sub", "sub-a", "checkout-a")), "applied");
  assert.equal(yield* applyPolarEvent(created("sub-alias", "sub-a", "checkout-a")), "repeated");

  yield* sql`INSERT INTO billing.checkout_origin VALUES('fixture-owner','leased-to-another-owner')`;

  for (const bad of [
    created("divergent-checkout", "sub-a", null),
    created("checkout-reused", "sub-b", "checkout-a"),
    created("foreign-hold", "sub-b", "leased-to-another-owner"),
  ])
    assert(Result.isFailure(yield* Effect.result(applyPolarEvent(bad))));
  yield* sql`DELETE FROM billing.checkout_origin WHERE checkout_id='leased-to-another-owner'`;
  yield* sql`INSERT INTO billing.polar_legacy_record VALUES('polar_admission_subscription','legacy-sub',
     '{"subscription_id":"legacy-sub","checkout_id":"closed-legacy-checkout"}'::jsonb)`;
  assert(
    Result.isFailure(
      yield* Effect.result(
        applyPolarEvent(created("foreign-legacy", "sub-b", "closed-legacy-checkout")),
      ),
    ),
  );
  yield* sql`DELETE FROM billing.polar_legacy_record WHERE relation='polar_admission_subscription' AND row_key='legacy-sub'`;
  assert.deepEqual(
    yield* sql`SELECT delivery_id,canonical_delivery_id FROM billing.polar_delivery
     WHERE event->>'customerId'=${customer} ORDER BY accepted_sequence`,
    [
      { delivery_id: "first-muted", canonical_delivery_id: "first-muted" },
      { delivery_id: "newer-full", canonical_delivery_id: "newer-full" },
      { delivery_id: "muted-again", canonical_delivery_id: "first-muted" },
      { delivery_id: "first-stale", canonical_delivery_id: "first-stale" },
      { delivery_id: "stale-again", canonical_delivery_id: "first-stale" },
      { delivery_id: "new-sub", canonical_delivery_id: "new-sub" },
      { delivery_id: "sub-alias", canonical_delivery_id: "new-sub" },
    ],
  );
  assert.deepEqual(
    yield* sql`SELECT COUNT(*)::int AS n FROM billing.polar_effect e JOIN billing.polar_delivery d USING(delivery_id)
      WHERE d.event->>'customerId'=${customer} AND d.outcome<>'applied'`,
    [{ n: 0 }],
  );
  yield* sql`INSERT INTO billing.polar_subscription(subscription_id,user_id,customer_id,product_id,baseline_status,baseline_active)
      VALUES('real-baseline',${owner},${customer},'A','active',true),('unproven-native',${owner},${customer},'A',null,null)`;
  assert.equal(
    yield* applyPolarEvent(created("baseline-first", "real-baseline", null)),
    "repeated",
  );
  assert.equal(
    yield* applyPolarEvent(created("baseline-alias", "real-baseline", null)),
    "repeated",
  );
  assert(
    Result.isFailure(
      yield* Effect.result(
        applyPolarEvent(created("different-origin", "real-baseline", "foreign")),
      ),
    ),
  );
  assert(
    Result.isFailure(
      yield* Effect.result(applyPolarEvent(created("no-proof", "unproven-native", null))),
    ),
  );
  // Simulate receipts imported from an earlier schema where the writer had only its wall clock.
  const historic = (id: string) => created(id, "baseline-only", "from-baseline");

  for (const id of ["historical-one", "historical-two"]) {
    const data = historic(id);
    yield* sql`INSERT INTO billing.polar_delivery(delivery_id,digest,event,outcome,received_at,accepted_sequence)
      VALUES(${id},${data.digest},${JSON.stringify(data)}::jsonb,'repeated','2026-11-30 02:00:00Z',NULL)`;
  }

  assert(Result.isFailure(yield* Effect.result(applyPolarEvent(historic("cannot-break-tie")))));
  yield* sql`UPDATE billing.polar_delivery SET received_at=received_at+interval '1 microsecond' WHERE delivery_id='historical-two'`;
  assert.equal(yield* applyPolarEvent(historic("proven-first")), "repeated");
  assert.deepEqual(
    yield* sql`SELECT canonical_delivery_id FROM billing.polar_delivery WHERE delivery_id='proven-first'`,
    [{ canonical_delivery_id: "historical-one" }],
  );
  // The enclosing judge replaces the sandbox billing rows with its production fixture.
  yield* sql`DELETE FROM auth."user" WHERE id=${owner}`;
});
