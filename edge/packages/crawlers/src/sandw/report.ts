import { Schema, SchemaGetter } from "effect";

const text = Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isMaxLength(500))));

// The supplier can send non-text values for optional display fields.
const optional = Schema.optionalKey(
  Schema.Unknown.pipe(
    Schema.decodeTo(Schema.NullOr(Schema.String), {
      decode: SchemaGetter.transform((value) => (Schema.is(Schema.String)(value) ? value : null)),
      encode: SchemaGetter.passthrough(),
    }),
  ),
);

const row = Schema.Struct({
  year: Schema.optionalKey(
    Schema.NullOr(Schema.Union([Schema.Finite, Schema.String.check(Schema.isMaxLength(20))])),
  ),
  make: text,
  model: text,
  vin: text,
  vinLast6: text,
  stockNumber: optional,
  color: optional,
  location: optional,
  arrivalDate: optional,
  imageUrl: optional,
});

const report = Schema.Struct({
  status: Schema.Literals(["current", "stale"]),
  lastSyncedAt: Schema.String.check(
    Schema.isPattern(/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?Z$/u),
  ),
  vehicles: Schema.Array(row).check(Schema.isMinLength(1), Schema.isMaxLength(10_000)),
});

export type SandwRecord = typeof row.Type;

export type SandwInventory = typeof report.Type;

const decode = Schema.decodeUnknownSync(Schema.fromJsonString(report));

export function parseSandwInventory(raw: string) {
  const parsed = decode(raw, { onExcessProperty: "error" });
  const instant = new Date(parsed.lastSyncedAt);

  if (
    !Number.isFinite(instant.getTime()) ||
    instant.toISOString().slice(0, 10) !== parsed.lastSyncedAt.slice(0, 10)
  )
    throw new Error("S&W supplied an invalid inventory sync date.");

  return parsed;
}

export function requiredRows(report: SandwInventory) {
  return report.vehicles
    .map((row) => JSON.stringify([row.vin, row.year, row.make, row.model, row.vinLast6]))
    .sort();
}
