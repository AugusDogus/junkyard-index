import assert from "node:assert/strict";
import { Effect, Result } from "effect";
import { SqlClient } from "effect/sql";
import { replayFencedPolarEvent } from "../src/subscriptions/polar-apply.ts";
import type { PolarEvent } from "../src/subscriptions/polar-event.ts";

export const verifyLegacyReceipt = Effect.fnUntraced(function* (
  old: Extract<PolarEvent, { type: "customer.state_changed" }>,
) {
  const sql = yield* SqlClient.SqlClient;
  assert(Result.isFailure(yield* Effect.result(replayFencedPolarEvent(old))));
  yield* sql`INSERT INTO billing.polar_admission_base SELECT true,repeat('e',64),p.environment,p.organization_id,p.receipt_digest,o.source_backup_sha256,o.auth_generation,o.generation,repeat('a',64)
    FROM billing.polar_generation p CROSS JOIN billing.operation_generation o`;

  const generation = {
    generation: "e".repeat(64),
    environment: "production",
    organization_id: old.organizationId,
    mode: "fenced",
  };

  yield* sql`INSERT INTO billing.polar_legacy_record VALUES('polar_admission_generation','1',${JSON.stringify(generation)}::jsonb)`;
  const key = JSON.stringify([old.type, old.customerId, "2026-11-30T01:00:00.123456Z"]);

  const receipt = {
    delivery_id: old.deliveryId,
    digest: old.digest,
    event: JSON.stringify(old),
    business_key: key,
    canonical_delivery_id: old.deliveryId,
    outcome: "applied",
    tier: "lite",
  };

  yield* sql`INSERT INTO billing.polar_legacy_record VALUES('polar_admission_delivery',${old.deliveryId},${JSON.stringify(receipt)}::jsonb)`;
  // Legacy committed the database update. A pending external event still prevents suppression.
  assert(Result.isFailure(yield* Effect.result(replayFencedPolarEvent(old))));

  for (const kind of ["disable_alerts", "subscription_state_changed"]) {
    const effect = {
      delivery_id: old.deliveryId,
      kind,
      status: "confirmed",
      evidence_sha256: "ce".repeat(32),
    };

    yield* sql`INSERT INTO billing.polar_legacy_record VALUES('polar_admission_effect',${JSON.stringify([old.deliveryId, kind])},${JSON.stringify(effect)}::jsonb)`;
  }

  assert(Result.isFailure(yield* Effect.result(replayFencedPolarEvent(old))));
  yield* sql`UPDATE billing.polar_writer w SET mode='candidate', revision=1, environment=b.environment,
    organization_id=b.organization_id, candidate_generation=b.polar_generation,
    legacy_generation=b.legacy_generation, snapshot_digest=b.snapshot_digest, read_end='2026-11-30T01:00:02.000000Z'
    FROM billing.polar_admission_base b WHERE b.singleton AND w.singleton`;
  assert.equal(yield* replayFencedPolarEvent(old), "repeated");

  const alias = {
    ...old,
    deliveryId: "legacy-alias",
    digest: "da".repeat(32),
    occurredAt: "2026-11-29T20:00:00.123456-05:00",
  };

  assert.equal(yield* replayFencedPolarEvent(alias), "repeated");
  assert.equal(yield* replayFencedPolarEvent(alias), "duplicate");

  yield* sql`UPDATE billing.polar_writer SET mode='fenced' WHERE singleton`;
  assert(Result.isFailure(yield* Effect.result(replayFencedPolarEvent(alias))));
  yield* sql`UPDATE billing.polar_writer SET mode='candidate' WHERE singleton`;

  for (const conflicting of [
    { ...old, digest: "bc".repeat(32) },
    { ...alias, deliveryId: "bad-owner", externalId: "other" },
    { ...alias, deliveryId: "different-product", productIds: ["E"] },
  ])
    assert(Result.isFailure(yield* Effect.result(replayFencedPolarEvent(conflicting))));
  assert.deepEqual(yield* sql`SELECT count(*)::int AS n FROM billing.polar_effect`, [{ n: 0 }]);
});
