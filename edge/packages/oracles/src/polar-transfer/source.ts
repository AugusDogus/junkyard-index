import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { failed } from "../auth-transfer/snapshot.ts";
import type { Archive } from "./archive.ts";
import { readScope } from "./scope.ts";
import {
  Checkout,
  Customer,
  Delivery,
  Image,
  Product,
  Subscription,
  orderedImage,
  rows,
  summary,
} from "./model.ts";
import { decodeEvent, utc6, validateImage } from "./validate.ts";

export const legacyRecords = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  return orderedImage(
    yield* Schema.decodeUnknownEffect(Image)(
      yield* sql`SELECT relation,row_key,row_image FROM billing.polar_legacy_record`,
    ),
  );
});

export const importLedger = Effect.fnUntraced(function* (archive: Archive) {
  const sql = yield* SqlClient.SqlClient;
  const frozen = validateImage(archive.image);
  const expected = summary(archive.image);

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`LOCK TABLE auth."user",auth_transfer.baseline,auth_transfer.event,billing.operation_generation,billing.operation_event,
      billing.polar_generation,billing.polar_product,billing.polar_customer,billing.polar_subscription,billing.checkout_origin,billing.polar_delivery,billing.polar_effect,
      billing.polar_admission_base,billing.polar_legacy_record IN EXCLUSIVE MODE`;
      const scope = yield* readScope(archive);

      if (
        scope.environment !== frozen.environment ||
        scope.organization_id !== frozen.organization_id ||
        scope.read_start < frozen.read_end
      )
        return yield* failed(
          "The legacy scope or its read horizon differs from the candidate Polar census.",
        );

      const [changes] =
        yield* sql`SELECT EXISTS(SELECT 1 FROM auth_transfer.event UNION ALL SELECT 1 FROM billing.operation_event UNION ALL SELECT 1 FROM billing.polar_delivery) AS changed`;

      if (changes?.changed !== false)
        return yield* failed(
          "Candidate writes began before the receipt import. Keep both ingresses fenced.",
        );
      const prior = yield* sql`SELECT 1 FROM billing.polar_admission_base WHERE singleton`;

      if (prior.length) {
        const exact =
          yield* sql`SELECT 1 FROM billing.polar_admission_base WHERE singleton AND legacy_generation=${frozen.generation} AND environment=${scope.environment} AND organization_id=${scope.organization_id} AND polar_generation=${scope.polar_generation} AND auth_generation=${archive.auth} AND billing_generation=${scope.billing_generation} AND source_backup_sha256=${archive.backup} AND snapshot_digest=${expected.digest}`;

        if (!exact.length)
          return yield* failed("A different webhook receipt generation is already installed.");
      } else {
        if ((yield* legacyRecords).length)
          return yield* failed("Unmanaged legacy webhook receipt rows exist.");

        for (const r of orderedImage(archive.image))
          yield* sql`INSERT INTO billing.polar_legacy_record(relation,row_key,row_image) VALUES(${r.relation},${r.row_key},${JSON.stringify(r.row_image)}::jsonb)`;
      }

      if (summary(yield* legacyRecords).digest !== expected.digest)
        return yield* failed("Candidate webhook receipt counts or row digests differ.");
      const products = rows(archive.image, "polar_admission_product", Product);
      const owners = rows(archive.image, "polar_admission_customer", Customer);
      const subscriptions = rows(archive.image, "polar_admission_subscription", Subscription);
      const origins = rows(archive.image, "polar_admission_checkout", Checkout);

      const productDiff =
        yield* sql`SELECT 1 FROM billing.polar_product p FULL JOIN jsonb_to_recordset(${JSON.stringify(products)}::jsonb) s(product_id text,tier text) USING (product_id) WHERE p.tier IS DISTINCT FROM s.tier LIMIT 1`;

      const ownerDiff =
        yield* sql`SELECT 1 FROM billing.polar_customer p FULL JOIN jsonb_to_recordset(${JSON.stringify(owners)}::jsonb) s(user_id text,customer_id text,tier text,state_at text,state_products text) USING (user_id) WHERE p.user_id IS NULL OR s.user_id IS NULL OR p.customer_id IS DISTINCT FROM s.customer_id OR p.tier<>s.tier LIMIT 1`;

      const subDiff =
        yield* sql`SELECT 1 FROM billing.polar_subscription p FULL JOIN jsonb_to_recordset(${JSON.stringify(subscriptions)}::jsonb) s(subscription_id text,user_id text,customer_id text,product_id text) USING (subscription_id) WHERE p.subscription_id IS NULL OR s.subscription_id IS NULL OR p.user_id IS DISTINCT FROM s.user_id OR p.customer_id<>s.customer_id OR p.product_id<>s.product_id LIMIT 1`;

      if (productDiff.length || ownerDiff.length || subDiff.length)
        return yield* failed(
          "Legacy catalog, owners or subscription bindings differ from the independent Polar census.",
        );

      for (const d of rows(archive.image, "polar_admission_delivery", Delivery)) {
        const event = decodeEvent(d.event);

        if (d.received_at > scope.read_start || utc6(event.occurredAt) > scope.read_start)
          return yield* failed("A historical receipt overlaps the final source census.");
      }

      for (const c of owners) {
        if (c.state_at !== null) {
          if (c.state_at > scope.read_start)
            return yield* failed("Legacy customer state crosses the census interval.");

          const ids = yield* sql<{
            ids: string[];
          }>`SELECT COALESCE(jsonb_agg(product_id), '[]'::jsonb) AS ids FROM billing.polar_subscription WHERE baseline_active AND user_id=${c.user_id}`;

          if (JSON.stringify([...(ids[0]?.ids ?? [])].sort()) !== c.state_products)
            return yield* failed(
              "The latest legacy customer products differ from the verified Polar census.",
            );
        }

        if (!prior.length && c.state_at !== null)
          yield* sql`UPDATE billing.polar_customer SET state_at=${c.state_at}::timestamptz,state_products=${c.state_products}::jsonb WHERE user_id=${c.user_id} AND state_at IS NULL`;
      }

      if (!prior.length) {
        const existing = yield* sql`SELECT 1 FROM billing.checkout_origin LIMIT 1`;

        if (existing.length) return yield* failed("Unmanaged checkout origin bindings exist.");

        for (const origin of origins)
          yield* sql`INSERT INTO billing.checkout_origin(user_id,checkout_id) VALUES(${origin.user_id},${origin.checkout_id})`;
      }

      const clocks =
        yield* sql`SELECT 1 FROM billing.polar_customer p JOIN jsonb_to_recordset(${JSON.stringify(owners)}::jsonb) s(user_id text,state_at text,state_products text) USING(user_id) WHERE p.state_at IS DISTINCT FROM s.state_at::timestamptz OR p.state_products IS DISTINCT FROM s.state_products::jsonb LIMIT 1`;

      const bindings =
        yield* sql`SELECT 1 FROM billing.checkout_origin p FULL JOIN jsonb_to_recordset(${JSON.stringify(origins)}::jsonb) s(user_id text,checkout_id text) USING(user_id) WHERE p.checkout_id IS DISTINCT FROM s.checkout_id LIMIT 1`;

      if (clocks.length || bindings.length)
        return yield* failed("Candidate event clocks or checkout bindings differ after import.");

      if (!prior.length)
        yield* sql`INSERT INTO billing.polar_admission_base(singleton,legacy_generation,environment,organization_id,polar_generation,source_backup_sha256,auth_generation,billing_generation,snapshot_digest) VALUES(true,${frozen.generation},${scope.environment},${scope.organization_id},${scope.polar_generation},${archive.backup},${archive.auth},${scope.billing_generation},${expected.digest})`;

      return expected;
    }),
  );
});
