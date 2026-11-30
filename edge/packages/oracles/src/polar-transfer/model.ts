import { Schema } from "effect";
import { digest } from "../alert-transfer/layout.ts";
import { failed } from "../auth-transfer/snapshot.ts";

const id = Schema.NonEmptyString;
export const Hash = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const Tier = Schema.Literals(["free", "lite", "full"]);
const Nullable = Schema.NullOr(id);

const clock = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/u),
);

export const Generation = Schema.Struct({
  singleton: Schema.Literal(1),
  generation: id,
  environment: Schema.Literals(["sandbox", "production"]),
  organization_id: id,
  read_end: clock,
  mode: Schema.Literal("fenced"),
  grant_id: Nullable,
});

export const Product = Schema.Struct({ product_id: id, tier: Schema.Literals(["lite", "full"]) });

export const Customer = Schema.Struct({
  user_id: id,
  customer_id: Nullable,
  tier: Tier,
  state_at: Schema.NullOr(clock),
  state_products: Nullable,
});

export const Subscription = Schema.Struct({
  subscription_id: id,
  user_id: Nullable,
  customer_id: id,
  product_id: id,
  checkout_id: Nullable,
});

export const Checkout = Schema.Struct({ user_id: id, checkout_id: id });
export const Outcome = Schema.Literals(["applied", "stale", "repeated"]);

export const Delivery = Schema.Struct({
  delivery_id: id,
  digest: Hash,
  event: id,
  business_key: id,
  canonical_delivery_id: id,
  outcome: Outcome,
  source: Schema.Literals(["legacy", "candidate"]),
  tier: Tier,
  active_count: Schema.Natural,
  received_at: clock,
});

const Kind = Schema.Literals([
  "checkout_completion",
  "conversion",
  "disable_alerts",
  "subscription_created",
  "subscription_state_changed",
]);

export const Settlement = Schema.Struct({
  delivery_id: id,
  kind: Kind,
  status: Schema.Literals(["confirmed", "disabled"]),
  claim_token: Schema.Null,
  evidence_sha256: Hash,
  evidence_json: Schema.NullOr(id),
});

export const tables = {
  polar_admission_generation: Generation,
  polar_admission_product: Product,
  polar_admission_customer: Customer,
  polar_admission_subscription: Subscription,
  polar_admission_checkout: Checkout,
  polar_admission_delivery: Delivery,
  polar_admission_effect: Settlement,
};

export const relations = [
  "polar_admission_generation",
  "polar_admission_product",
  "polar_admission_customer",
  "polar_admission_subscription",
  "polar_admission_checkout",
  "polar_admission_delivery",
  "polar_admission_effect",
] as const;

export const Relation = Schema.Literals(relations);

export type Relation = typeof Relation.Type;

const Cell = Schema.Union([Schema.String, Schema.Int, Schema.Null]);
export const Fields = Schema.Record(Schema.String, Cell);

export type Fields = typeof Fields.Type;

export const RecordImage = Schema.Struct({ relation: Relation, row_key: id, row_image: Fields });

export type RecordImage = typeof RecordImage.Type;

export const Image = Schema.Array(RecordImage);

export type Image = typeof Image.Type;

export const strict = { onExcessProperty: "error" } as const;

export function recordOf(relation: Relation, row: Fields): RecordImage {
  const names = Object.keys(tables[relation].fields);
  const ordered: Record<string, typeof Cell.Type> = {};

  for (const name of names) {
    const value = row[name];

    if (value === undefined)
      throw failed("An admission column is missing. Preserve the fenced catalog.");
    ordered[name] = value;
  }

  if (names.length !== Object.keys(row).length)
    throw failed("An admission column has no transfer mapping. Review the source catalog.");
  const primary = names[0];

  if (!primary) throw failed("Admission relation lacks a reviewed primary key.");

  const key =
    relation === "polar_admission_effect"
      ? JSON.stringify([ordered.delivery_id, ordered.kind])
      : String(ordered[primary]);

  return { relation, row_key: key, row_image: ordered };
}

export function orderedImage(image: Image) {
  const records = image
    .map((r) => {
      const record = recordOf(r.relation, r.row_image);

      if (record.row_key !== r.row_key)
        throw failed("Admission receipt primary key differs from its row image.");

      return record;
    })
    .sort(
      (a, b) =>
        Buffer.compare(Buffer.from(a.relation), Buffer.from(b.relation)) ||
        Buffer.compare(Buffer.from(a.row_key), Buffer.from(b.row_key)),
    );

  for (const [index, r] of records.entries()) {
    const prior = records[index - 1];

    if (prior?.relation === r.relation && prior.row_key === r.row_key)
      throw failed("Duplicate admission receipt primary key.");
  }

  return records;
}

export function summary(image: Image) {
  const ordered = orderedImage(image);

  const tables = relations.map((relation) => {
    const rows = ordered.filter((r) => r.relation === relation);

    return { relation, count: rows.length, sha256: digest(JSON.stringify(rows)) };
  });

  return { digest: digest(JSON.stringify(tables)), tables };
}

export function rows<T>(
  image: Image,
  relation: Relation,
  schema: Schema.ConstraintDecoder<T, never>,
): T[] {
  return image
    .filter((r) => r.relation === relation)
    .map((r) => Schema.decodeUnknownSync(schema)(r.row_image, strict));
}
