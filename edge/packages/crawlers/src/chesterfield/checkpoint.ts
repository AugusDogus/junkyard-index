import { createHash } from "node:crypto";
import { Schema } from "effect";

const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const yard = Schema.Literals(["Richmond", "Fort Lee", "Southside"]);
const vin = Schema.NonEmptyString.check(Schema.isMaxLength(17));
const stock = Schema.String.check(Schema.isPattern(/^\d{12}$/));
const shared = { yard, stock, identity: digest, description: digest };

const photo = Schema.Struct({
  blob: Schema.NonEmptyString.check(Schema.isMaxLength(1024)),
  hash: digest,
});

const seen = Schema.Union([
  Schema.Struct({ ...shared, status: Schema.Literal("incomplete"), vin: Schema.NullOr(vin) }),
  Schema.Struct({
    ...shared,
    status: Schema.Literal("available"),
    vin,
    photo: Schema.NullOr(photo),
  }),
]);

export type ChesterfieldSeen = typeof seen.Type;

const checkpoint = Schema.Struct({
  planDigest: digest,
  queryIndex: Schema.Natural,
  rowIndex: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 498 })),
  pageDigest: Schema.NullOr(digest),
  newest: Schema.Natural,
  duplicateVehicles: Schema.Natural,
  seen: Schema.Array(seen).check(Schema.isMaxLength(10_000)),
});

export type ChesterfieldCheckpoint = typeof checkpoint.Type;

export const ChesterfieldCheckpointReceipt = Schema.Struct({
  sha256: digest,
  body: Schema.NonEmptyString.check(Schema.isMaxLength(16_000_000)),
});

export type ChesterfieldCheckpointReceipt = typeof ChesterfieldCheckpointReceipt.Type;

const sha = (raw: string) => createHash("sha256").update(raw).digest("hex");

export function encodeChesterfieldCheckpoint(value: ChesterfieldCheckpoint) {
  const body = JSON.stringify(value);

  if (body.length > 16_000_000 || value.seen.length > 10_000)
    throw new Error("Chesterfield checkpoint exceeds its supported inventory bound.");

  return { sha256: sha(body), body };
}

/** The durable caller pins the checksum separately from the staged checkpoint bytes. */
export function decodeChesterfieldCheckpoint(
  receipt: ChesterfieldCheckpointReceipt,
  planDigest: string,
  queryCount: number,
) {
  if (receipt.body.length > 16_000_000 || sha(receipt.body) !== receipt.sha256)
    throw new Error("Chesterfield checkpoint bytes changed.");

  const state = Schema.decodeUnknownSync(checkpoint)(JSON.parse(receipt.body), {
    onExcessProperty: "error",
  });

  if (
    state.planDigest !== planDigest ||
    state.queryIndex >= queryCount ||
    (state.pageDigest === null) !== (state.rowIndex === 0) ||
    state.duplicateVehicles > queryCount * 499 ||
    (state.queryIndex === 0 && state.rowIndex === 0)
  )
    throw new Error("Chesterfield checkpoint does not match catalog or cursor bounds.");

  return state;
}
