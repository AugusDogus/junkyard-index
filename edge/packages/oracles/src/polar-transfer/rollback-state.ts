import { Config, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { failed } from "../auth-transfer/snapshot.ts";
import { digest } from "../alert-transfer/layout.ts";
import { backupDigest } from "../billing-transfer/frozen-file.ts";
import { readPolarFence } from "../billing-transfer/checkout-fence.ts";
import { prepareRelease } from "./release.ts";
import { readScope } from "./scope.ts";
import { legacyRecords } from "./source.ts";
import { CandidateDelivery, projectEvents } from "./candidate-events.ts";
import {
  Checkout,
  Customer,
  Product,
  Settlement,
  Subscription,
  recordOf,
  rows,
  orderedImage,
  summary,
  strict,
  type RecordImage,
} from "./model.ts";
import { validateImage, utc6 } from "./validate.ts";
import type { Archive } from "./archive.ts";

export const requireNoLedger = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const [catalog] =
    yield* sql`SELECT to_regclass('billing.polar_generation') IS NOT NULL AS polar, to_regclass('billing.polar_admission_base') IS NOT NULL AS ledger`;

  if (catalog?.polar) {
    yield* sql`LOCK TABLE billing.polar_generation IN SHARE MODE`;

    if ((yield* sql`SELECT 1 FROM billing.polar_generation LIMIT 1`).length)
      return yield* failed(
        "Use the combined webhook ledger rollback. Supply the encrypted admission archive.",
      );
  }

  if (catalog?.ledger) {
    yield* sql`LOCK TABLE billing.polar_admission_base IN SHARE MODE`;

    if ((yield* sql`SELECT 1 FROM billing.polar_admission_base LIMIT 1`).length)
      return yield* failed("The webhook ledger requires its matching encrypted admission archive.");
  }
});

export const rollbackLedger = Effect.fnUntraced(function* (a: Archive) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`LOCK TABLE billing.polar_admission_base,billing.polar_legacy_record,billing.polar_generation,billing.polar_product,billing.polar_customer,billing.polar_subscription,billing.polar_delivery,billing.polar_effect,billing.polar_settlement,billing.checkout_origin IN SHARE MODE`;
  const scope = yield* readScope(a);
  const frozen = validateImage(a.image);
  const src = summary(a.image);

  const base =
    yield* sql`SELECT 1 FROM billing.polar_admission_base WHERE singleton AND snapshot_digest=${src.digest} AND polar_generation=${scope.polar_generation} AND environment=${scope.environment} AND organization_id=${scope.organization_id} AND auth_generation=${a.auth} AND billing_generation=${scope.billing_generation} AND source_backup_sha256=${a.backup} AND legacy_generation=${frozen.generation}`;

  if (!base.length || summary(yield* legacyRecords).digest !== src.digest)
    return yield* failed(
      "The frozen SQLite receipt archive differs from the imported webhook generation.",
    );

  const products = yield* Schema.decodeUnknownEffect(Schema.Array(Product))(
    yield* sql`SELECT product_id,tier FROM billing.polar_product ORDER BY product_id COLLATE "C"`,
  );

  const customers = yield* Schema.decodeUnknownEffect(Schema.Array(Customer))(
    yield* sql`SELECT user_id,customer_id,tier,to_char(state_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS state_at, state_products::text AS state_products FROM billing.polar_customer ORDER BY user_id COLLATE "C"`,
  );

  const subscriptions = yield* Schema.decodeUnknownEffect(Schema.Array(Subscription))(
    yield* sql`SELECT subscription_id,user_id,customer_id,product_id,NULL::text AS checkout_id FROM billing.polar_subscription ORDER BY subscription_id COLLATE "C"`,
  );

  const origins = yield* Schema.decodeUnknownEffect(Schema.Array(Checkout))(
    yield* sql`SELECT user_id,checkout_id FROM billing.checkout_origin ORDER BY user_id COLLATE "C"`,
  );

  const roster = yield* Config.NonEmptyString("BILLING_ROLLBACK_ROSTER");
  const ownerIds = yield* sql<{ id: string }>`SELECT id FROM auth."user" ORDER BY id COLLATE "C"`;

  const receipt = yield* readPolarFence(
    ownerIds.map((r) => r.id),
    yield* backupDigest(roster),
  );

  const activeProducts = yield* Schema.decodeUnknownEffect(
    Schema.Array(
      Schema.Struct({
        user_id: Schema.NonEmptyString,
        products: Schema.Array(Schema.NonEmptyString),
      }),
    ),
  )(
    yield* sql`SELECT c.user_id, COALESCE(c.state_products,
    (SELECT jsonb_agg(s.product_id) FROM billing.polar_subscription s WHERE s.user_id=c.user_id AND s.baseline_active),
    '[]'::jsonb) AS products FROM billing.polar_customer c ORDER BY c.user_id COLLATE "C"`,
  );

  const end = utc6(receipt.readCompletedAt);

  if (
    receipt.organizationId !== scope.organization_id ||
    receipt.environment !== scope.environment ||
    utc6(receipt.readStartedAt) <= scope.read_end ||
    receipt.activeProductsSha256 !==
      digest(JSON.stringify(activeProducts.map((c) => [c.user_id, [...c.products].sort()]))) ||
    receipt.accountBindingsSha256 !==
      digest(JSON.stringify(customers.map((c) => [c.user_id, c.customer_id, c.tier]))) ||
    receipt.subscriptionBindingsSha256 !==
      digest(
        JSON.stringify(
          subscriptions.map((s) => [s.subscription_id, s.user_id, s.customer_id, s.product_id]),
        ),
      )
  )
    return yield* failed(
      "Fresh rollback reconciliation differs from the candidate customer or subscription identities, tier or horizon.",
    );
  const next = { ...frozen, generation: receipt.receiptSha256, read_end: end };
  const current: RecordImage[] = [recordOf("polar_admission_generation", next)];

  for (const p of products) current.push(recordOf("polar_admission_product", p));

  const decodeProducts = Schema.decodeUnknownSync(
    Schema.fromJsonString(Schema.Array(Schema.NonEmptyString)),
  );

  for (const c of customers)
    current.push(
      recordOf("polar_admission_customer", {
        ...c,
        state_products:
          c.state_products === null ? null : JSON.stringify(decodeProducts(c.state_products)),
      }),
    );

  for (const c of origins) current.push(recordOf("polar_admission_checkout", c));

  const recorded = yield* Schema.decodeUnknownEffect(Schema.Array(CandidateDelivery))(
    yield* sql`SELECT delivery_id,digest,event,outcome,canonical_delivery_id,legacy_canonical_delivery_id,accepted_sequence::text,to_char(received_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS received_at FROM billing.polar_delivery ORDER BY accepted_sequence,delivery_id COLLATE "C"`,
    strict,
  );

  const projected = projectEvents(
    a.image,
    current,
    recorded,
    scope.organization_id,
    scope.read_end,
    utc6(receipt.readStartedAt),
  );

  for (const s of subscriptions) {
    const expected = projected.subs.get(s.subscription_id);

    if (
      !expected ||
      s.customer_id !== expected.customer_id ||
      s.user_id !== expected.user_id ||
      s.product_id !== expected.product_id
    )
      return yield* failed(
        "Subscription ownership or products differ from verified creation history.",
      );
    current.push(
      recordOf("polar_admission_subscription", { ...s, checkout_id: expected.checkout_id }),
    );
  }

  if (subscriptions.length !== projected.subs.size)
    return yield* failed("A verified subscription disappeared from the candidate.");

  const settled = yield* Schema.decodeUnknownEffect(Schema.Array(Settlement))(
    yield* sql`SELECT e.delivery_id,e.kind,s.disposition AS status,NULL::text AS claim_token,s.evidence_sha256,NULL::text AS evidence_json FROM billing.polar_effect e LEFT JOIN billing.polar_settlement s USING(delivery_id,kind)`,
  );

  for (const r of a.image)
    if (r.relation === "polar_admission_delivery" || r.relation === "polar_admission_effect")
      current.push(r);

  for (const e of settled) current.push(recordOf("polar_admission_effect", e));
  current.push(...projected.records);
  const output = orderedImage(current);
  validateImage(output, a.image);
  const originalProducts = rows(a.image, "polar_admission_product", Product);

  if (JSON.stringify(originalProducts) !== JSON.stringify(products))
    return yield* failed("The candidate product catalog changed after the initial transfer.");
  const release = yield* prepareRelease(scope.polar_generation, next, summary(output).digest);

  return { image: output, release };
});
